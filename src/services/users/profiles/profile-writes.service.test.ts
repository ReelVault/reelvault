import { beforeEach, expect, test } from "bun:test";

import { DomainError } from "@/utils/errors/domain.errors";

import { insertProfiles, insertVerifiedUser } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { assertProfileFields, normalizeProfilePin, requireOwnedProfile } from "./profile-writes.service";

const db = useTestDatabase();
const ARGON2ID_PREFIX = /^\$argon2id\$/;

beforeEach(async () => {
	await insertVerifiedUser(db.client(), "user-1", "User");
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
});

function codeOf(run: () => unknown): string | undefined {
	try {
		run();
	} catch (error) {
		return error instanceof DomainError ? error.code : undefined;
	}

	return undefined;
}

test("the user routes refuse a profile of another account", async () => {
	await expect(requireOwnedProfile({ userId: "user-2", profileId: "profile-1", onForeign: "forbidden" })).rejects.toMatchObject({
		category: "forbidden",
		code: "profile.not_owned",
	});
});

test("the admin routes read another account's profile as absent", async () => {
	await expect(requireOwnedProfile({ userId: "user-2", profileId: "profile-1", onForeign: "not_found" })).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
	});
});

test("a null PIN clears the stored value", async () => {
	expect(await normalizeProfilePin(null, "leave")).toBeNull();
});

test("an omitted PIN leaves the stored value alone", async () => {
	expect(await normalizeProfilePin(undefined, "clear")).toBeUndefined();
});

test("a blank PIN leaves the stored value on the user path and clears it on the admin path", async () => {
	expect(await normalizeProfilePin("", "leave")).toBeUndefined();
	expect(await normalizeProfilePin("", "clear")).toBeNull();
});

test("a non-empty PIN is hashed", async () => {
	const normalized = await normalizeProfilePin("1234", "leave");

	expect(normalized).toMatch(ARGON2ID_PREFIX);
});

test("a name longer than the limit is refused", () => {
	expect(codeOf(() => assertProfileFields({ name: "x".repeat(101) }))).toBe("profile.name_too_long");
});

test("an avatar that is not a web or local image path is refused", () => {
	expect(codeOf(() => assertProfileFields({ avatarUrl: "data:image/png;base64,AAAA" }))).toBe("profile.avatar_url_invalid");
});
