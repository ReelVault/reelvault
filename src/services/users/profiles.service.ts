import type {
	CreateProfile,
	FieldsQuery,
	PaginatedResponse,
	PaginationQuery,
	ProfileFilters,
	ProfilePreferenceDefaults,
	ProfilePreferences,
	ProfileSorting,
	SelectFields,
	SwitchProfile,
	UpdateProfile,
	UpdateProfilePreferences,
} from "@reelvault/sdk/common";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { applyFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { parseStandardQuery } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { imageUploadService } from "@/modules/images/image-upload.service";
import { profilePreferencesRepository } from "@/repositories/profile-preferences.repository";
import { type ProfileRow, profilesRepository } from "@/repositories/profiles.repository";
import { hashProfilePin, verifyProfilePin } from "@/utils/crypto.utils";
import { assertFound, assertUserId, DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { isProfileUnlocked, profilePinFingerprint, signProfileUnlock } from "@/utils/profile-unlock.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { clearWrongPins, pinAttemptStatus, recordWrongPin } from "./profile-pin-attempts.limiter";
import { assertPolicyExists, type ResolvedProfilePolicy, resolvePolicyById, resolveProfilePolicy } from "./profile-policy.service";
import { profileSessionLockService } from "./profile-session-lock.service";

const EXTERNAL_AVATAR_URL_PATTERN = /^https?:\/\//i;
/** Longest profile name the server stores. */
const MAX_PROFILE_NAME_LENGTH = 100;
/** An avatar is an absolute web URL or a local image path the server issued; a `javascript:` or `data:` URL is refused. */
const AVATAR_URL_PATTERN = /^(https?:\/\/|\/v1\/images\/)/i;

/** The request's active profile selection and the proof it already passed a PIN, if any. */
export interface ProfileSwitchContext {
	activeProfileId?: string | undefined;
	unlockToken?: string | undefined;
	/** The sign-in session; a session-held lock outranks the profile the cookie names. */
	sessionId?: string | undefined;
}

/** The request's active profile, which decides what this client may manage. */
export interface ProfileActorContext {
	activeProfileId?: string | undefined;
}

/**
 * Leaving a profile whose policy locks switching needs proof the target profile
 * was unlocked, unless the target runs under the same policy (one kid's profile
 * to a sibling's). Returns whether an unlock token supplied the proof.
 */
async function assertSwitchAllowed(
	active: ProfileRow | undefined,
	target: ProfileRow,
	userId: string | undefined,
	body: SwitchProfile,
	context: ProfileSwitchContext,
): Promise<boolean> {
	if (!active || active.userId !== userId || active.id === target.id) return false;
	const activePolicy = await resolvePolicyById(active.policyId);
	if (!activePolicy.lockSwitching || target.policyId === active.policyId) return false;

	// With no PIN on the target there is no proof an adult could supply here.
	if (!target.pin) {
		throw new DomainError("forbidden", "The target profile needs a PIN before leaving a locked profile", {
			code: "profile.pin_required",
		});
	}

	const unlocked = isProfileUnlocked(target, context.unlockToken, env.BETTER_AUTH_SECRET);
	if (!(body.pin || unlocked)) {
		throw new DomainError("forbidden", "Switching out of a locked profile requires the target PIN", {
			code: "profile.switch_locked",
		});
	}

	return unlocked;
}

/** The profile a switch leaves: a session-held lock outranks the profile the cookie names. */
async function findSwitchOrigin(userId: string | undefined, context: ProfileSwitchContext): Promise<ProfileRow | undefined> {
	if (userId) {
		const locked = await profileSessionLockService.lockedProfile(context.sessionId, userId);
		if (locked) return locked;
	}
	if (!context.activeProfileId) return undefined;

	return await profilesRepository.findByPrimaryId({ primaryId: context.activeProfileId });
}

function managementRefused(message: string, code: string): DomainError {
	return new DomainError("forbidden", message, { code });
}

/** Fields a restricted profile may still change on itself. */
const SELF_EDITABLE_FIELDS = new Set(["name", "avatarUrl"]);

/**
 * What a client acting as `activeProfileId` may do to the account's profiles.
 * A restricted profile edits only its own name and avatar; changing which
 * policy a profile runs under, or removing a restricted profile, needs an
 * active profile without a policy, so a restriction is never lifted from
 * inside it.
 */
async function assertCanManage(
	actor: ProfileActorContext,
	target: ProfileRow | undefined,
	change: { fields?: readonly string[]; policyChange?: boolean; deletion?: boolean },
): Promise<void> {
	const activePolicy: ResolvedProfilePolicy = await resolveProfilePolicy(actor.activeProfileId);
	if (activePolicy.id !== null) {
		const editsSelf = target?.id === actor.activeProfileId;
		const onlySelfFields = (change.fields ?? []).every((field) => SELF_EDITABLE_FIELDS.has(field));
		if (!(editsSelf && onlySelfFields && !change.policyChange && !change.deletion))
			throw managementRefused("A restricted profile cannot manage profiles", "profile.management_restricted");
	}

	const touchesPolicy = change.policyChange === true || (change.deletion === true && target?.policyId);
	if (touchesPolicy && !actor.activeProfileId)
		throw managementRefused("Changing a profile policy needs an active unrestricted profile", "profile.policy_change_needs_profile");
}

/** Refuses the values a profile row must not hold: an over-long name, or an avatar that is not a web or local image URL. */
function assertProfileFields(fields: { name?: string | undefined; avatarUrl?: string | null | undefined }): void {
	if (fields.name !== undefined && fields.name.length > MAX_PROFILE_NAME_LENGTH) {
		throw new DomainError("validation", `Profile name must not exceed ${MAX_PROFILE_NAME_LENGTH} characters`, {
			code: "profile.name_too_long",
			params: { maxLength: MAX_PROFILE_NAME_LENGTH },
		});
	}

	if (typeof fields.avatarUrl === "string" && !AVATAR_URL_PATTERN.test(fields.avatarUrl)) {
		throw new DomainError("validation", "Profile avatar must be a web URL or a local image path", { code: "profile.avatar_url_invalid" });
	}
}

class ProfilesService {
	readonly serviceName = "ProfilesService";
	readonly logger = createLogger("ProfilesService");

	#stripPin<T extends { pin: string | null }>(profile: T): T {
		// The (hashed) PIN never leaves the server; the frontend learns
		// "PIN required" from the switch endpoint's 403 instead.
		return { ...profile, pin: null };
	}

	async getAll<F extends string>(
		query?: PaginationQuery & FieldsQuery<F> & ProfileFilters & ProfileSorting,
		userId?: string,
	): Promise<PaginatedResponse<SelectFields<ProfileRow, F>>> {
		return await runSafely(this, "getAll", async () => {
			assertUserId(userId);
			const page = await profilesRepository.findPage({ ...query, userId });

			return { ...page, data: page.data.map((row) => this.#stripPin(row)) };
		});
	}

	async getById<F extends string>(profileId: string, query?: FieldsQuery<F>, userId?: string): Promise<SelectFields<ProfileRow, F>> {
		return await runSafely(this, "getById", async () => {
			const profile = await this.findOwnedProfile(profileId, userId);
			const { fields } = parseStandardQuery(query);

			return applyFields(this.#stripPin(profile), fields);
		});
	}

	/**
	 * Profile avatars from external URLs (dicebear picker) violate the web-UI
	 * CSP `img-src 'self'` under single-port hosting and break offline instances.
	 * Download through the images pipeline once, then point the profile at the
	 * local /v1/images copy. Failures keep the original URL (visible fallback).
	 */
	async #localizeExternalAvatar(profileId: string, avatarUrl: string | null | undefined): Promise<string | null | undefined> {
		if (!(avatarUrl && EXTERNAL_AVATAR_URL_PATTERN.test(avatarUrl))) return avatarUrl;

		try {
			const { avatarUrl: localUrl } = await imageProcessingService.replaceProfileAvatarFromUrl(profileId, avatarUrl);

			return localUrl;
		} catch (error) {
			this.logger.warn(`Avatar localization failed for profile ${profileId}: ${String(error)}`);

			return avatarUrl;
		}
	}

	async create<F extends string>(
		body: CreateProfile,
		query?: FieldsQuery<F>,
		userId?: string,
		actor: ProfileActorContext = {},
	): Promise<SelectFields<ProfileRow, F>> {
		return await runSafely(this, "create", async () => {
			assertUserId(userId);
			assertProfileFields(body);
			// The block belongs to the active profile's policy: a parent keeps
			// creating profiles while a kid's profile, when active, cannot.
			const activePolicy = await resolveProfilePolicy(actor.activeProfileId);
			if (activePolicy.blockProfileCreation)
				throw new DomainError("forbidden", "This profile cannot create profiles", { code: "profile.creation_blocked" });
			// A new profile may start restricted from anywhere; only lifting a policy is guarded.
			await assertPolicyExists(body.policyId);

			// Administrative quota (0 = unlimited) — keep self-hosted instances from
			// unbounded profile growth.
			const maxProfiles = serverConfig.profiles.maxProfilesPerUser;
			if (maxProfiles > 0) {
				const profileCount = await profilesRepository.countByUserId(userId);
				if (profileCount >= maxProfiles) {
					throw new DomainError("conflict", `Profile limit reached (${maxProfiles} per user)`, { code: "profile.limit_reached" });
				}
			}

			const isExists = await profilesRepository.isNameTaken({ userId, name: body.name });
			if (isExists) throw new DomainError("conflict", "Profile with the same name already exists", { code: "profile.name_conflict" });

			// The source profile is checked before anything is created; the copy itself runs after the profile exists.
			const { copyPreferencesFromProfileId, ...profileBody } = body;
			if (copyPreferencesFromProfileId) await this.findOwnedProfile(copyPreferencesFromProfileId, userId);

			const payload = { ...profileBody, pin: await hashProfilePin(profileBody.pin) };
			const profile = await profilesRepository.createAndRead(userId, payload, query);
			assertFound(profile, "Profile", "newly created");
			if (copyPreferencesFromProfileId) {
				await profilePreferencesRepository.copyFrom({ sourceProfileId: copyPreferencesFromProfileId, targetProfileId: profile.id });
			}

			return this.#stripPin(await this.localizeAndPersistAvatar(profile.id, profile));
		});
	}

	/**
	 * Localizes an external avatar URL and persists the local copy. The create
	 * path omits `query` (responds with the projected `profile`); the update
	 * path passes it so the persisted row is re-read with the caller's fields.
	 */
	private async localizeAndPersistAvatar<F extends string>(
		profileId: string,
		profile: SelectFields<ProfileRow, F>,
		query?: FieldsQuery<F>,
	): Promise<SelectFields<ProfileRow, F>> {
		const localized = await this.#localizeExternalAvatar(profileId, profile.avatarUrl);
		if (localized === undefined || localized === profile.avatarUrl) return profile;

		const updated = await profilesRepository.updateAndRead(profileId, { avatarUrl: localized }, query);
		if (!query) return { ...profile, avatarUrl: localized };

		return updated ?? profile;
	}

	async update<F extends string>(
		profileId: string,
		body: UpdateProfile,
		query?: FieldsQuery<F>,
		userId?: string,
		actor: ProfileActorContext = {},
	): Promise<SelectFields<ProfileRow, F>> {
		return await runSafely(this, "update", async () => {
			assertUserId(userId);
			assertProfileFields(body);
			const profile = await this.findOwnedProfile(profileId, userId);
			// A key sent as undefined by an in-process caller changes nothing, so it is not a field being set.
			const fields = Object.keys(body).filter((key) => Reflect.get(body, key) !== undefined);
			const policyChange = "policyId" in body && body.policyId !== profile.policyId;
			await assertCanManage(actor, profile, { fields, policyChange });
			if (policyChange) await assertPolicyExists(body.policyId);

			// Renaming onto a sibling's name would otherwise die on the unique
			// index as a raw 500 — same pre-check the create path runs.
			if (body.name !== undefined && body.name !== profile.name) {
				const nameTaken = await profilesRepository.isNameTaken({ userId, name: body.name, excludeId: profileId });
				if (nameTaken) throw new DomainError("conflict", "Profile with the same name already exists", { code: "profile.name_conflict" });
			}

			// An omitted PIN leaves the stored one alone; an explicit null removes it. Dropping the null
			// here (hashProfilePin returns undefined for it) made removal a silent no-op.
			let pin: string | null | undefined = null;
			if (body.pin !== null) {
				pin = await hashProfilePin(body.pin);
			}
			const payload = { ...body, pin };
			const result = await profilesRepository.updateAndRead(profileId, payload, query);
			assertFound(result, "Profile", profileId);

			return this.#stripPin(await this.localizeAndPersistAvatar(profileId, result, query));
		});
	}

	async delete(profileId: string, userId?: string, actor: ProfileActorContext = {}): Promise<{ success: boolean }> {
		return await runSafely(this, "delete", async () => {
			assertUserId(userId);
			// awaits: sequential — ownership and the actor's rights are checked before the delete
			const profile = await this.findOwnedProfile(profileId, userId);
			await assertCanManage(actor, profile, { deletion: true });

			await profilesRepository.deleteOwned({ profileId, userId });

			return { success: true };
		});
	}

	async switch(
		body: SwitchProfile,
		userId?: string,
		context: ProfileSwitchContext = {},
	): Promise<{ success: boolean; profileId: string; unlockToken: string | null }> {
		return await runSafely(this, "switch", async () => {
			// The session lock, or else the selection cookie, names the profile being left even when
			// its own PIN proof is missing — leaving a locked profile must still require the target PIN.
			const [profile, active] = await Promise.all([this.findOwnedProfile(body.profileId, userId), findSwitchOrigin(userId, context)]);

			const hasUnlockProof = await assertSwitchAllowed(active, profile, userId, body, context);

			if (profile.pin && !hasUnlockProof) {
				// Wrong PINs are counted per user and profile; the reply tells the client how many remain.
				// A missing PIN is not counted, so probing for the PIN prompt costs nothing.
				const attemptKey = `${userId ?? "anonymous"}:${profile.id}`;
				const status = pinAttemptStatus(attemptKey);
				if (status.attemptsRemaining === 0) {
					throw new DomainError("too_many_requests", "Too many wrong PIN attempts", {
						code: "profile.pin_locked",
						params: { retryAfterSeconds: status.retryAfterSeconds },
					});
				}

				// Granular code — the client translates by code instead of matching
				// the (developer-facing) message string. A missing PIN answers with the
				// same code so the client opens the PIN modal instead of a generic error.
				if (!(body.pin && (await verifyProfilePin(profile.pin, body.pin)))) {
					if (body.pin) recordWrongPin(attemptKey);

					throw new DomainError("forbidden", "Invalid PIN", {
						code: "profile.pin_invalid",
						params: { attemptsRemaining: pinAttemptStatus(attemptKey).attemptsRemaining },
					});
				}

				clearWrongPins(attemptKey);
			}

			// Proof (signed, HttpOnly) that this client passed the profile PIN, bound to
			// the current PIN hash. Only meaningful for PIN-protected profiles — a token
			// issued for an unprotected profile must not unlock it after a PIN is added.
			let unlockToken: string | null = null;
			if (profile.pin) {
				unlockToken = signProfileUnlock(profile.id, env.BETTER_AUTH_SECRET, profilePinFingerprint(profile.pin));
			}

			await profileSessionLockService.recordSwitch(context.sessionId, profile);

			return { success: true, profileId: profile.id, unlockToken };
		});
	}

	async getPreferences(profileId: string, userId?: string): Promise<ProfilePreferences> {
		return await runSafely(this, "getPreferences", async () => {
			await this.findOwnedProfile(profileId, userId);

			return await profilePreferencesRepository.getEffective({ profileId });
		});
	}

	/** Whether a PIN is set. The PIN itself never leaves the server; the owner only needs this to offer removing it. */
	async hasPin(profileId: string, userId?: string): Promise<{ hasPin: boolean }> {
		return await runSafely(this, "hasPin", async () => {
			const profile = await this.findOwnedProfile(profileId, userId);

			return { hasPin: profile.pin !== null };
		});
	}

	async updatePreferences(profileId: string, body: UpdateProfilePreferences, userId?: string): Promise<ProfilePreferences> {
		return await runSafely(this, "updatePreferences", async () => {
			await this.findOwnedProfile(profileId, userId);

			return await profilePreferencesRepository.applyUpdate({ profileId, body });
		});
	}

	/** Copies another profile's preference overrides onto this one; both profiles must belong to the same account. */
	async copyPreferences(profileId: string, sourceProfileId: string, userId?: string): Promise<ProfilePreferences> {
		return await runSafely(this, "copyPreferences", async () => {
			await Promise.all([this.findOwnedProfile(profileId, userId), this.findOwnedProfile(sourceProfileId, userId)]);

			return await profilePreferencesRepository.copyFrom({ sourceProfileId, targetProfileId: profileId });
		});
	}

	/** Server defaults every profile falls back to when it has no stored overrides. */
	getPreferenceDefaults(): ProfilePreferenceDefaults {
		return serverConfig.profiles.defaultPreferences;
	}

	async resetPreferences(profileId: string, userId?: string): Promise<ProfilePreferences> {
		return await runSafely(this, "resetPreferences", async () => {
			await this.findOwnedProfile(profileId, userId);

			return await profilePreferencesRepository.reset({ profileId });
		});
	}

	async uploadAvatar(profileId: string, file: File, userId?: string): Promise<{ avatarUrl: string }> {
		return await runSafely(this, "uploadAvatar", async () => {
			// awaits: sequential — ownership is checked before the avatar is uploaded
			await this.findOwnedProfile(profileId, userId);

			const uploaded = await imageUploadService.upload(file, { ownerType: "profile", ownerId: profileId, variant: "avatar" });
			const { avatarUrl } = await imageProcessingService.replaceProfileAvatarWithUpload(profileId, uploaded);

			return { avatarUrl };
		});
	}

	/** Fetches a profile and asserts the authenticated user owns it (404, then 403). */
	private async findOwnedProfile(profileId: string, userId?: string): Promise<ProfileRow> {
		assertUserId(userId);
		const profile = await profilesRepository.findByPrimaryId({ primaryId: profileId });
		assertFound(profile, "Profile", profileId);
		if (profile.userId !== userId)
			throw new DomainError("forbidden", "Profile does not belong to the authenticated user", { code: "profile.not_owned" });

		return profile;
	}
}

export const profilesService = new ProfilesService();
