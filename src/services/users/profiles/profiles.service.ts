import type {
	CreateProfile,
	ErrorCode,
	FieldsQuery,
	PaginationQuery,
	Profile,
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
import type { DefinedPage } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { parseStandardQuery } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { downloadsService } from "@/modules/downloads/downloads.service";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { imageUploadService } from "@/modules/images/image-upload.service";
import { WS_CLOSE_TRY_AGAIN_LATER } from "@/modules/realtime/realtime.constants";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { type ProfileRow, profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { quickConnectService } from "@/services/auth/quick-connect/quick-connect.service";
import { endProfileStreams } from "@/services/auth/sessions/session-revocation.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { hashProfilePin, isProfilePinHashed, verifyProfilePin } from "@/utils/crypto/crypto.utils";
import { assertFound, assertUserId, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isProfileUnlocked, profilePinFingerprint, signProfileUnlock } from "@/utils/profiles/profile-unlock.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { clearWrongPins, pinAttemptStatus, recordWrongPin } from "./profile-pin-attempts.limiter";
import {
	assertPolicyExists,
	isPolicyAtLeastAsRestrictive,
	type ResolvedProfilePolicy,
	resolvePolicyById,
	resolveProfilePolicy,
} from "./profile-policy.service";
import {
	clearProfilePreferences,
	copyProfilePreferences,
	readProfilePreferences,
	saveProfilePreferences,
} from "./profile-preferences.service";
import { profileSessionLockService } from "./profile-session-lock.service";
import { assertProfileFields, assertProfileNameAvailable, normalizeProfilePin, requireOwnedProfile } from "./profile-writes.service";
import { runBeforeProfileCreate } from "./profile.hooks";

const EXTERNAL_AVATAR_URL_PATTERN = /^https?:\/\//i;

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
	/** The client named a PIN-protected profile without a valid unlock token. */
	profileLocked?: boolean | undefined;
}

/**
 * Leaving a profile whose policy locks switching needs proof the target profile
 * was unlocked, unless the target runs under the same policy (one kid's profile
 * to a sibling's). Returns whether an unlock token supplied the proof.
 */
function unlockTargetForSwitch(target: ProfileRow, body: SwitchProfile, context: ProfileSwitchContext): boolean {
	// With no PIN on the target there is no proof an adult could supply here.
	if (!target.pin) {
		throw new DomainError("forbidden", "The target profile needs a PIN before leaving a locked profile", {
			code: "profile.pin_required",
		});
	}

	const unlocked = isProfileUnlocked(target, context.unlockToken, env.BETTER_AUTH_SECRET, context.sessionId);
	if (!(body.pin || unlocked)) {
		throw new DomainError("forbidden", "Switching out of a locked profile requires the target PIN", {
			code: "profile.switch_locked",
		});
	}

	return unlocked;
}

async function assertSwitchAllowed(
	active: ProfileRow | null | undefined,
	target: ProfileRow,
	userId: string | undefined,
	body: SwitchProfile,
	context: ProfileSwitchContext,
): Promise<boolean> {
	// No active profile id means no proof of leaving a lock; an id that is not an
	// owned profile is treated the same way (fail closed), not as "no profile".
	if (active === undefined) return false;
	if (active === null) return unlockTargetForSwitch(target, body, context);
	if (active.userId !== userId || active.id === target.id) return false;
	const activePolicy = await resolvePolicyById(active.policyId);
	if (!activePolicy.lockSwitching || target.policyId === active.policyId) return false;

	return unlockTargetForSwitch(target, body, context);
}

/** The profile a switch leaves: a session-held lock outranks the profile the cookie names; `null` means an unknown/foreign id. */
async function findSwitchOrigin(userId: string | undefined, context: ProfileSwitchContext): Promise<ProfileRow | null | undefined> {
	if (userId) {
		const locked = await profileSessionLockService.lockedProfile(context.sessionId, userId);
		if (locked) return locked;
	}
	if (!context.activeProfileId) return undefined;

	// Filtered by owner at the read: a foreign id never loads another account's row.
	if (!userId) return null;

	return (await profilesRepository.findByUserAndId(userId, context.activeProfileId)) ?? null;
}

function managementRefused(message: string, code: ErrorCode): DomainError {
	return new DomainError("forbidden", message, { code });
}

async function assertCanCreateProfile(actor: ProfileActorContext, userId: string): Promise<void> {
	if (actor.profileLocked === true) throw managementRefused("A locked profile cannot manage profiles", "profile.management_restricted");
	if (!(actor.activeProfileId || (await profilesRepository.isOpenAccountCached(userId))))
		throw managementRefused("An active profile is required to manage profiles", "profile.management_restricted");
}

async function resolveNewProfileName(actor: ProfileActorContext, userId: string, name: string): Promise<string> {
	// awaits: sequential — the actor check must refuse before the profile-creation hook runs.
	await assertCanCreateProfile(actor, userId);
	const resolved = await runBeforeProfileCreate({ userId, name });

	return resolved;
}

/** Verifies a switch PIN, reserving the attempt before the async hash check, and upgrades a legacy plaintext PIN. */
async function verifyPinForSwitch(
	profileId: string,
	storedPin: string,
	userId: string | undefined,
	providedPin: string | undefined,
): Promise<string> {
	const attemptKey = `${userId ?? "anonymous"}:${profileId}`;
	const status = pinAttemptStatus(attemptKey);
	if (status.attemptsRemaining === 0) {
		throw new DomainError("too_many_requests", "Too many wrong PIN attempts", {
			code: "profile.pin_locked",
			params: { retryAfterSeconds: status.retryAfterSeconds },
		});
	}
	// Granular code — the client translates by code instead of matching the
	// (developer-facing) message string. A missing PIN answers with the same code
	// so the client opens the PIN modal instead of a generic error.
	if (!providedPin) {
		throw new DomainError("forbidden", "Invalid PIN", {
			code: "profile.pin_invalid",
			params: { attemptsRemaining: status.attemptsRemaining },
		});
	}
	recordWrongPin(attemptKey);
	if (!(await verifyProfilePin(storedPin, providedPin))) {
		throw new DomainError("forbidden", "Invalid PIN", {
			code: "profile.pin_invalid",
			params: { attemptsRemaining: pinAttemptStatus(attemptKey).attemptsRemaining },
		});
	}
	clearWrongPins(attemptKey);
	if (isProfilePinHashed(storedPin)) return storedPin;
	const hashed = await hashProfilePin(providedPin);
	if (!hashed) return storedPin;
	await profilesRepository.updateAndRead(profileId, { pin: hashed });

	return hashed;
}

/** Fields a restricted profile may still change on itself. */
const SELF_EDITABLE_FIELDS = new Set(["name", "avatarUrl"]);

/**
 * What a client acting as `activeProfileId` may do to the account's profiles.
 * A restricted profile edits only its own name and avatar, plus its own
 * preference and avatar writes (`selfService`); changing which policy a
 * profile runs under, or removing a restricted profile, needs an active
 * profile without a policy, so a restriction is never lifted from inside it.
 * A self-service write to any other profile is a sibling write and refused.
 */
async function assertCanManage(
	actor: ProfileActorContext,
	target: ProfileRow | undefined,
	change: { fields?: readonly string[]; policyChange?: boolean; deletion?: boolean; selfService?: boolean },
): Promise<void> {
	if (actor.profileLocked === true) throw managementRefused("A locked profile cannot manage profiles", "profile.management_restricted");

	const activePolicy: ResolvedProfilePolicy = await resolveProfilePolicy(actor.activeProfileId);
	if (activePolicy.id !== null) {
		const editsSelf = target?.id === actor.activeProfileId;
		const onlySelfFields = (change.fields ?? []).every((field) => SELF_EDITABLE_FIELDS.has(field));
		const allowedSelfChange = onlySelfFields || change.selfService === true;
		if (!(editsSelf && allowedSelfChange && !change.policyChange && !change.deletion))
			throw managementRefused("A restricted profile cannot manage profiles", "profile.management_restricted");
	}

	const touchesPolicy = change.policyChange === true || (change.deletion === true && target?.policyId);
	if (touchesPolicy && !actor.activeProfileId)
		throw managementRefused("Changing a profile policy needs an active unrestricted profile", "profile.policy_change_needs_profile");

	// On an account with any PIN or policy, omitting the active profile is not an
	// unrestricted actor: management writes need a selected profile.
	if (!actor.activeProfileId && target && !(await profilesRepository.isOpenAccountCached(target.userId)))
		throw managementRefused("An active profile is required to manage profiles", "profile.management_restricted");
}

class ProfilesService {
	readonly serviceName = "ProfilesService";
	readonly logger = createLogger("ProfilesService");

	/** The API view of a profile row: the (hashed) PIN never leaves the server, `hasPin` tells the client a switch will ask for one, and timestamps are wire strings. */
	#toProfileView(profile: ProfileRow): Profile {
		return {
			id: profile.id,
			userId: profile.userId,
			name: profile.name,
			avatarUrl: profile.avatarUrl,
			policyId: profile.policyId,
			hasPin: profile.pin !== null,
			createdAt: profile.createdAt.toISOString(),
			updatedAt: profile.updatedAt.toISOString(),
		};
	}

	async getAll<F extends string>(
		query?: PaginationQuery & FieldsQuery<F> & ProfileFilters & ProfileSorting,
		userId?: string,
	): Promise<DefinedPage<SelectFields<Profile, F>>> {
		return await runSafely(this, "getAll", async () => {
			assertUserId(userId);
			const { fields: _fields, ...restQuery } = query ?? {};
			const page = await profilesRepository.findPage({ ...restQuery, userId });
			const fields = parseFields({ fields: query?.fields });

			return { ...page, data: page.data.map((row) => applyFields<Profile, F>(this.#toProfileView(row), fields)) };
		});
	}

	async getById<F extends string>(profileId: string, query?: FieldsQuery<F>, userId?: string): Promise<SelectFields<Profile, F>> {
		return await runSafely(this, "getById", async () => {
			const profile = await this.findOwnedProfile(profileId, userId);

			return this.#projectOwnedProfile(profile, query);
		});
	}

	/** The owned profile with its preferences, under the one ownership check the profile read already made. */
	async getByIdWithPreferences<F extends string>(
		profileId: string,
		query?: FieldsQuery<F>,
		userId?: string,
	): Promise<SelectFields<Profile, F> & { preferences: ProfilePreferences }> {
		return await runSafely(this, "getByIdWithPreferences", async () => {
			const profile = await this.findOwnedProfile(profileId, userId);
			const core = this.#projectOwnedProfile(profile, query);
			const preferences = await readProfilePreferences(profile.id);

			return { ...core, preferences };
		});
	}

	#projectOwnedProfile<F extends string>(profile: ProfileRow, query?: FieldsQuery<F>): SelectFields<Profile, F> {
		const { fields } = parseStandardQuery(query);

		return applyFields<Profile, F>(this.#toProfileView(profile), fields);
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
	): Promise<SelectFields<Profile, F>> {
		return await runSafely(this, "create", async () => {
			assertUserId(userId);
			assertProfileFields(body);
			// Before any check or write: the hook may rename the profile, and the checks below then see the new name.
			// awaits: sequential — the hook may rename the profile, and the policy and name checks must see the renamed one.
			const name = await resolveNewProfileName(actor, userId, body.name);
			// The block belongs to the active profile's policy: a parent keeps
			// creating profiles while a kid's profile, when active, cannot.
			const activePolicy = await resolveProfilePolicy(actor.activeProfileId);
			if (activePolicy.blockProfileCreation)
				throw new DomainError("forbidden", "This profile cannot create profiles", { code: "profile.creation_blocked" });
			// A new profile may start restricted from anywhere; only lifting a policy is guarded.
			await assertPolicyExists(body.policyId);
			// A switch-locked profile must not create its way out of the lock: the new
			// profile (including an omitted or null policy, i.e. unrestricted) has to
			// restrict at least everything the active profile's policy restricts.
			if (activePolicy.lockSwitching) {
				const candidatePolicy = await resolvePolicyById(body.policyId);
				if (!isPolicyAtLeastAsRestrictive(candidatePolicy, activePolicy))
					throw managementRefused("A switch-locked profile cannot create a less restricted profile", "profile.management_restricted");
			}

			// Administrative quota (0 = unlimited) — keep self-hosted instances from
			// unbounded profile growth.
			const maxProfiles = serverConfig.profiles.maxProfilesPerUser;
			if (maxProfiles > 0) {
				const profileCount = await profilesRepository.countByUserId(userId);
				if (profileCount >= maxProfiles) {
					throw new DomainError("conflict", `Profile limit reached (${maxProfiles} per user)`, { code: "profile.limit_reached" });
				}
			}

			await assertProfileNameAvailable({ userId, name });

			// The source profile is checked before anything is created; the copy itself runs after the profile exists.
			const { copyPreferencesFromProfileId, ...profileBody } = { ...body, name };
			if (copyPreferencesFromProfileId) await this.findOwnedProfile(copyPreferencesFromProfileId, userId);

			const payload = { ...profileBody, pin: await normalizeProfilePin(profileBody.pin, "leave") };
			const profile = await profilesRepository.createAndRead(userId, payload);
			assertFound(profile, "Profile", "newly created");
			// Every profile owns its system default list from the moment it exists.
			await playlistsRepository.ensureDefaultForProfile(profile.id);
			if (copyPreferencesFromProfileId) {
				await copyProfilePreferences(copyPreferencesFromProfileId, profile.id);
			}
			pluginEventBus.publish("profile.created", { profileId: profile.id, userId });

			const localized = await this.localizeAndPersistAvatar(profile.id, profile);
			const fields = parseFields({ fields: query?.fields });

			return applyFields<Profile, F>(this.#toProfileView(localized), fields);
		});
	}

	/**
	 * Localizes an external avatar URL and persists the local copy. The create
	 * path omits `query` (responds with the projected `profile`); the update
	 * path passes it so the persisted row is re-read with the caller's fields.
	 */
	private async localizeAndPersistAvatar(profileId: string, profile: ProfileRow): Promise<ProfileRow> {
		const localized = await this.#localizeExternalAvatar(profileId, profile.avatarUrl);
		if (localized === undefined || localized === profile.avatarUrl) return profile;

		const updated = await profilesRepository.updateAndRead(profileId, { avatarUrl: localized });

		return updated ?? { ...profile, avatarUrl: localized };
	}

	async update<F extends string>(
		profileId: string,
		body: UpdateProfile,
		query?: FieldsQuery<F>,
		userId?: string,
		actor: ProfileActorContext = {},
	): Promise<SelectFields<Profile, F>> {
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
				await assertProfileNameAvailable({ userId, name: body.name, excludeId: profileId });
			}

			// An omitted PIN leaves the stored one alone; an explicit null removes it.
			const pin = await normalizeProfilePin(body.pin, "leave");
			const payload = { ...body, pin };
			const result = await profilesRepository.updateAndRead(profileId, payload);
			assertFound(result, "Profile", profileId);
			// A live socket cached the profile's PIN/policy state at handshake; make it re-handshake from the new row.
			if (policyChange || pin !== undefined) realtimeService.disconnectProfile(profileId);

			const localized = await this.localizeAndPersistAvatar(profileId, result);
			const parsedFields = parseFields({ fields: query?.fields });

			return applyFields<Profile, F>(this.#toProfileView(localized), parsedFields);
		});
	}

	async delete(profileId: string, userId?: string, actor: ProfileActorContext = {}): Promise<{ success: boolean }> {
		return await runSafely(this, "delete", async () => {
			assertUserId(userId);
			// awaits: sequential — ownership and the actor's rights are checked before the delete
			const profile = await this.findOwnedProfile(profileId, userId);
			await assertCanManage(actor, profile, { deletion: true });

			await downloadsService.deleteAllForProfiles([profileId]);
			await profilesRepository.deleteOwned({ profileId, userId });
			await endProfileStreams(profileId);
			await quickConnectService.removeForProfile(profileId);
			pluginEventBus.publish("profile.deleted", { profileId, userId: profile.userId });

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
			let storedPin = profile.pin;
			if (storedPin && !hasUnlockProof) storedPin = await verifyPinForSwitch(profile.id, storedPin, userId, body.pin);

			// Proof (signed, HttpOnly) that this client passed the profile PIN, bound to
			// the current PIN hash. Only meaningful for PIN-protected profiles — a token
			// issued for an unprotected profile must not unlock it after a PIN is added.
			let unlockToken: string | null = null;
			if (storedPin && context.sessionId) {
				unlockToken = signProfileUnlock(profile.id, context.sessionId, env.BETTER_AUTH_SECRET, profilePinFingerprint(storedPin));
			}

			await profileSessionLockService.recordSwitch(context.sessionId, profile);
			// The socket cached the old role/profile at handshake; close it with a retryable
			// code so clients reconnect under the newly selected profile and policy.
			if (context.sessionId) {
				realtimeService.disconnectAuthSession(context.sessionId, "Profile changed", WS_CLOSE_TRY_AGAIN_LATER);
			}
			pluginEventBus.publish("profile.switched", { profileId: profile.id, userId: profile.userId });

			return { success: true, profileId: profile.id, unlockToken };
		});
	}

	async getPreferences(profileId: string, userId?: string): Promise<ProfilePreferences> {
		return await runSafely(this, "getPreferences", async () => {
			await this.findOwnedProfile(profileId, userId);

			return await readProfilePreferences(profileId);
		});
	}

	async updatePreferences(
		profileId: string,
		body: UpdateProfilePreferences,
		userId?: string,
		actor: ProfileActorContext = {},
	): Promise<ProfilePreferences> {
		return await runSafely(this, "updatePreferences", async () => {
			const profile = await this.findOwnedProfile(profileId, userId);
			await assertCanManage(actor, profile, { selfService: true });

			return await saveProfilePreferences(profileId, body);
		});
	}

	/** Copies another profile's preference overrides onto this one; both profiles must belong to the same account. */
	async copyPreferences(
		profileId: string,
		sourceProfileId: string,
		userId?: string,
		actor: ProfileActorContext = {},
	): Promise<ProfilePreferences> {
		return await runSafely(this, "copyPreferences", async () => {
			const [profile] = await Promise.all([this.findOwnedProfile(profileId, userId), this.findOwnedProfile(sourceProfileId, userId)]);
			await assertCanManage(actor, profile, { selfService: true });

			return await copyProfilePreferences(sourceProfileId, profileId);
		});
	}

	/** Server defaults every profile falls back to when it has no stored overrides. */
	getPreferenceDefaults(): ProfilePreferenceDefaults {
		return serverConfig.profiles.defaultPreferences;
	}

	async resetPreferences(profileId: string, userId?: string, actor: ProfileActorContext = {}): Promise<ProfilePreferences> {
		return await runSafely(this, "resetPreferences", async () => {
			const profile = await this.findOwnedProfile(profileId, userId);
			await assertCanManage(actor, profile, { selfService: true });

			return await clearProfilePreferences(profileId);
		});
	}

	async uploadAvatar(profileId: string, file: File, userId?: string, actor: ProfileActorContext = {}): Promise<{ avatarUrl: string }> {
		return await runSafely(this, "uploadAvatar", async () => {
			// awaits: sequential — ownership and the actor's rights are checked before the avatar is uploaded
			const profile = await this.findOwnedProfile(profileId, userId);
			await assertCanManage(actor, profile, { fields: ["avatarUrl"] });

			const uploaded = await imageUploadService.upload(file, { ownerType: "profile", ownerId: profileId, variant: "avatar" });
			const { avatarUrl } = await imageProcessingService.replaceProfileAvatarWithUpload(profileId, uploaded);

			return { avatarUrl };
		});
	}

	/** Fetches a profile and asserts the authenticated user owns it; a foreign profile reads as absent (404). */
	private async findOwnedProfile(profileId: string, userId?: string): Promise<ProfileRow> {
		return await requireOwnedProfile({ userId, profileId, onForeign: "not_found" });
	}
}

export const profilesService = new ProfilesService();
