import { type ProfileRow, profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { hashProfilePin } from "@/utils/crypto/crypto.utils";
import { assertFound, assertUserId, DomainError } from "@/utils/errors/domain.errors";

/** Longest profile name the server stores. */
export const MAX_PROFILE_NAME_LENGTH = 100;
/** An avatar is an absolute web URL or a local image path the server issued; a `javascript:` or `data:` URL is refused. */
export const PROFILE_AVATAR_URL_PATTERN = /^(https?:\/\/|\/v1\/images\/)/i;

/** Refuses the values a profile row must not hold: an over-long name, or an avatar that is not a web or local image URL. */
export function assertProfileFields(fields: { name?: string | undefined; avatarUrl?: string | null | undefined }): void {
	if (fields.name !== undefined && fields.name.length > MAX_PROFILE_NAME_LENGTH) {
		throw new DomainError("validation", `Profile name must not exceed ${MAX_PROFILE_NAME_LENGTH} characters`, {
			code: "profile.name_too_long",
			params: { maxLength: MAX_PROFILE_NAME_LENGTH },
		});
	}

	if (typeof fields.avatarUrl === "string" && !PROFILE_AVATAR_URL_PATTERN.test(fields.avatarUrl)) {
		throw new DomainError("validation", "Profile avatar must be a web URL or a local image path", { code: "profile.avatar_url_invalid" });
	}
}

/** Refuses a name already used by another profile of the account. */
export async function assertProfileNameAvailable(input: { userId: string; name: string; excludeId?: string | undefined }): Promise<void> {
	const filter =
		input.excludeId === undefined
			? { userId: input.userId, name: input.name }
			: { userId: input.userId, name: input.name, excludeId: input.excludeId };
	if (await profilesRepository.isNameTaken(filter))
		throw new DomainError("conflict", "Profile with the same name already exists", { code: "profile.name_conflict" });
}

export type EmptyPinBehavior = "leave" | "clear";

/**
 * Hashes a PIN write: `null` removes the stored PIN, `undefined` leaves it
 * alone. The two callers disagree on a blank string — the user route leaves the
 * PIN untouched while the admin route removes it — so the caller states which
 * behavior it wants instead of the difference living in two branches.
 */
export async function normalizeProfilePin(pin: string | undefined, empty: EmptyPinBehavior): Promise<string | undefined>;
export async function normalizeProfilePin(pin: string | null, empty: EmptyPinBehavior): Promise<string | null>;
export async function normalizeProfilePin(pin: string | null | undefined, empty: EmptyPinBehavior): Promise<string | null | undefined>;
export async function normalizeProfilePin(pin: string | null | undefined, empty: EmptyPinBehavior): Promise<string | null | undefined> {
	if (pin === null) return null;
	if (pin === "") return empty === "clear" ? null : undefined;

	return await hashProfilePin(pin);
}

export type ForeignProfileResult = "forbidden" | "not_found";

/**
 * The account's profile, or the failure its caller exposes: the user routes
 * differentiate a foreign profile (403 `profile.not_owned`) while the admin
 * routes read another account's profile as absent (404 `entity.not_found`).
 */
export async function requireOwnedProfile(input: {
	userId: string | undefined;
	profileId: string;
	onForeign: ForeignProfileResult;
}): Promise<ProfileRow> {
	assertUserId(input.userId);
	const profile = await profilesRepository.findByPrimaryId({ primaryId: input.profileId });
	assertFound(profile, "Profile", input.profileId);
	if (profile.userId === input.userId) return profile;
	if (input.onForeign === "not_found") assertFound(undefined, "Profile", input.profileId);

	throw new DomainError("forbidden", "Profile does not belong to the authenticated user", { code: "profile.not_owned" });
}
