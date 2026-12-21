import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { env } from "@/config/env.config";
import { downloadsService } from "@/modules/downloads/downloads.service";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { imageUploadService } from "@/modules/images/image-upload.service";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { hashProfilePin, verifyProfilePin } from "@/utils/crypto/crypto.utils";
import { isProfileUnlocked, verifyProfileUnlock } from "@/utils/profiles/profile-unlock.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { connectSocketDouble, unregisterSocketDoubles } from "../../../../tests/helpers/realtime-socket.helper";
import {
	insertProfilePolicies,
	insertProfilePreferenceOverrides,
	insertProfiles,
	insertUsers,
	type ProfileInsert,
	type ProfileRow,
	selectPlaylists,
	selectProfilePreferenceOverrides,
	selectProfiles,
} from "../../../../tests/helpers/rows.fixture";
import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { clearWrongPins, recordWrongPin } from "./profile-pin-attempts.limiter";
import { profilesService } from "./profiles.service";

// Profiles are real rows. The PIN attempt counter is process-wide, so the key these tests use is cleared after each one.
const db = useTestDatabase();
const ATTEMPT_KEYS = [
	"user-1:profile-kids",
	"user-1:profile-adult",
	"user-1:profile-other-adult",
	"user-1:profile-kids-target",
	"user-1:profile-active-adult",
];
const stubs: MethodStub[] = [];

async function seedAccounts(): Promise<void> {
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Owner", email: "owner@example.com", emailVerified: true },
		{ id: "user-2", name: "Other", email: "other@example.com", emailVerified: true },
	]);
}

async function seedProfile(row: ProfileInsert): Promise<void> {
	await insertProfiles(db.client(), row);
}

async function storedProfile(id: string): Promise<ProfileRow | undefined> {
	const row = (await selectProfiles(db.client())).find((item) => item.id === id);

	return row;
}

async function kidsPinHash(): Promise<string | null> {
	return (await hashProfilePin("2468")) ?? null;
}

async function seedLockedCreationPolicies(): Promise<void> {
	await insertProfilePolicies(db.client(), [
		{
			id: "policy-locked",
			name: "Locked",
			rules: {
				"profiles.lockSwitching": true,
				"content.restrictRatings": true,
				"content.allowedRatings": ["G", "PG"],
				"content.includeUnrated": false,
			},
		},
		{
			id: "policy-broader",
			name: "Broader",
			rules: {
				"profiles.lockSwitching": true,
				"content.restrictRatings": true,
				"content.allowedRatings": ["G", "PG", "R"],
				"content.includeUnrated": false,
			},
		},
		{
			id: "policy-stricter",
			name: "Stricter",
			rules: {
				"profiles.lockSwitching": true,
				"content.restrictRatings": true,
				"content.allowedRatings": ["G"],
				"content.includeUnrated": false,
				"playback.block": true,
			},
		},
	]);
}

async function overridesOf(profileId: string): Promise<Array<[string, string]>> {
	const rows = await selectProfilePreferenceOverrides(db.client());

	return rows
		.filter((row) => row.profileId === profileId)
		.map((row) => [row.key, row.value] as [string, string])
		.toSorted((a, b) => a[0].localeCompare(b[0]));
}

beforeEach(async () => {
	for (const key of ATTEMPT_KEYS) clearWrongPins(key);
	await seedAccounts();
	await insertProfilePolicies(db.client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "profiles.lockSwitching": true, "profiles.blockCreation": true },
	});
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const key of ATTEMPT_KEYS) clearWrongPins(key);
	unregisterSocketDoubles();
});

describe("profilesService.getById", () => {
	test("reports whether a profile has a PIN without returning it", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", pin: await kidsPinHash() });
		await seedProfile({ id: "profile-open", userId: "user-1", name: "Open" });

		const locked = await profilesService.getById("profile-kids", undefined, "user-1");
		const open = await profilesService.getById("profile-open", undefined, "user-1");

		expect(locked).toMatchObject({ hasPin: true });
		expect(locked).not.toHaveProperty("pin");
		expect(open).toMatchObject({ hasPin: false });
		expect(open).not.toHaveProperty("pin");
	});

	test("refuses to show another account's profile", async () => {
		await seedProfile({ id: "profile-other", userId: "user-2", name: "NotMine" });

		await expect(profilesService.getById("profile-other", undefined, "user-1")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
		});
	});
});

describe("profilesService.getByIdWithPreferences", () => {
	test("reads the owned profile once and returns it with its preferences", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex" });
		await insertProfilePreferenceOverrides(db.client(), [{ profileId: "profile-1", key: "theme", value: "dark" }]);
		const original = profilesRepository.findByPrimaryId;
		const stub = stubMethod(profilesRepository, "findByPrimaryId", (params) => original(params));
		stubs.push(stub);

		const result = await profilesService.getByIdWithPreferences("profile-1", undefined, "user-1");

		expect(stub.calls).toHaveLength(1);
		expect(result.id).toBe("profile-1");
		expect(result.name).toBe("Alex");
		expect(result.userId).toBe("user-1");
		expect(result.hasPin).toBe(false);
		expect(result.preferences.profileId).toBe("profile-1");
		expect(result.preferences.theme).toBe("dark");
		expect(result.preferences.audioLanguageMode).toBe("pinned");
	});

	test("answers entity.not_found for a missing profile", async () => {
		await expect(profilesService.getByIdWithPreferences("profile-missing", undefined, "user-1")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Profile", entityId: "profile-missing" },
		});
	});

	test("reads another account's profile as not found", async () => {
		await seedProfile({ id: "profile-other", userId: "user-2", name: "NotMine" });

		await expect(profilesService.getByIdWithPreferences("profile-other", undefined, "user-1")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
		});
	});
});

describe("profilesService.switch", () => {
	test("answers with profile.pin_invalid (403) — not a 404 — when a PIN-protected profile is opened without a PIN", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", pin: await kidsPinHash() });

		await expect(profilesService.switch({ profileId: "profile-kids" }, "user-1")).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.pin_invalid",
		});
	});

	test("rejects a wrong PIN with profile.pin_invalid and reports the attempts left", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", pin: await kidsPinHash() });

		await expect(profilesService.switch({ profileId: "profile-kids", pin: "0000" }, "user-1")).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.pin_invalid",
			params: { attemptsRemaining: 9 },
		});
	});

	test("locks a profile after ten wrong PINs and reports the retry delay", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", pin: await kidsPinHash() });
		for (let attempt = 0; attempt < 10; attempt++) recordWrongPin("user-1:profile-kids");

		await expect(profilesService.switch({ profileId: "profile-kids", pin: "2468" }, "user-1")).rejects.toMatchObject({
			category: "too_many_requests",
			code: "profile.pin_locked",
			params: { retryAfterSeconds: 900 },
		});
	});

	test("a correct PIN opens the PIN-protected profile and returns an unlock token", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", pin: await kidsPinHash() });

		const opened = await profilesService.switch({ profileId: "profile-kids", pin: "2468" }, "user-1", { sessionId: "session-1" });

		expect(opened).toMatchObject({ success: true, profileId: "profile-kids" });
		expect(verifyProfileUnlock(opened.unlockToken ?? undefined, env.BETTER_AUTH_SECRET)).toMatchObject({
			profileId: "profile-kids",
			sessionId: "session-1",
		});
	});

	test("parallel wrong PIN attempts spend the budget before verifying so no more than ten reach the hash check", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", pin: await kidsPinHash() });

		const results = await Promise.all(
			Array.from({ length: 12 }, async () => {
				try {
					await profilesService.switch({ profileId: "profile-kids", pin: "0000" }, "user-1");

					return "opened";
				} catch (error) {
					return (error as { code?: string }).code ?? "unexpected";
				}
			}),
		);

		expect(results.filter((code) => code === "profile.pin_invalid")).toHaveLength(10);
		expect(results.filter((code) => code === "profile.pin_locked")).toHaveLength(2);
	});

	test("a successful switch upgrades a legacy plaintext PIN to a hash and binds the unlock token to it", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", pin: "1234" });

		const opened = await profilesService.switch({ profileId: "profile-kids", pin: "1234" }, "user-1", { sessionId: "session-1" });
		const stored = await storedProfile("profile-kids");

		expect(stored?.pin?.startsWith("$argon2id$")).toBe(true);
		expect(await verifyProfilePin(stored?.pin ?? "", "1234")).toBe(true);
		expect(
			isProfileUnlocked({ id: "profile-kids", pin: stored?.pin }, opened.unlockToken ?? undefined, env.BETTER_AUTH_SECRET, "session-1"),
		).toBe(true);
	});

	test("reports a malformed stored PIN hash as an internal failure instead of a wrong PIN", async () => {
		await seedProfile({ id: "profile-broken", userId: "user-1", name: "Broken", pin: "$argon2id$not-a-real-hash" });

		await expect(profilesService.switch({ profileId: "profile-broken", pin: "1234" }, "user-1")).rejects.toMatchObject({
			category: "internal",
			code: "internal",
		});
	});

	test("refuses a profile that belongs to another account", async () => {
		await seedProfile({ id: "profile-other", userId: "user-2", name: "NotMine" });

		await expect(profilesService.switch({ profileId: "profile-other" }, "user-1")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
		});
	});
});

describe("profilesService.switch locked-profile guard", () => {
	test("switching profiles closes the session's realtime sockets so they reconnect with the new identity", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", pin: await kidsPinHash() });
		const socket = connectSocketDouble("conn-profile-switch", "user-1", "session-switch");

		await profilesService.switch({ profileId: "profile-kids", pin: "2468" }, "user-1", { sessionId: "session-switch" });

		expect(socket.closed).toBe(true);
	});

	test("a foreign or missing active profile id fails closed instead of acting like no profile", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids", pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult" });

		await expect(
			profilesService.switch({ profileId: "profile-adult" }, "user-1", { activeProfileId: "profile-other" }),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.pin_required" });
	});

	test("refuses to leave a kids profile without the target PIN", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids", pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult", pin: await hashProfilePin("1234") });

		await expect(
			profilesService.switch({ profileId: "profile-adult" }, "user-1", { activeProfileId: "profile-kids" }),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.switch_locked" });
	});

	test("needs a PIN on the target before a kids profile may be left", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids", pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult" });

		await expect(
			profilesService.switch({ profileId: "profile-adult" }, "user-1", { activeProfileId: "profile-kids" }),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.pin_required" });
	});

	test("leaves a kids profile with the target PIN", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids", pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult", pin: await hashProfilePin("1234") });

		const opened = await profilesService.switch({ profileId: "profile-adult", pin: "1234" }, "user-1", {
			activeProfileId: "profile-kids",
			sessionId: "session-1",
		});

		expect(opened).toMatchObject({ success: true, profileId: "profile-adult" });
		expect(verifyProfileUnlock(opened.unlockToken ?? undefined, env.BETTER_AUTH_SECRET)).toMatchObject({
			profileId: "profile-adult",
			sessionId: "session-1",
		});
	});

	test("leaves a kids profile with a proof already issued for the target", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids", pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult", pin: await hashProfilePin("1234") });
		const earlierUnlock = await profilesService.switch({ profileId: "profile-adult", pin: "1234" }, "user-1", { sessionId: "session-1" });

		const opened = await profilesService.switch({ profileId: "profile-adult" }, "user-1", {
			activeProfileId: "profile-kids",
			unlockToken: earlierUnlock.unlockToken ?? undefined,
			sessionId: "session-1",
		});

		expect(opened.success).toBe(true);
	});

	test("refuses a proof issued for a different profile", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids", pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult", pin: await hashProfilePin("1234") });
		await seedProfile({ id: "profile-other-adult", userId: "user-1", name: "Other", pin: await hashProfilePin("5678") });
		const otherUnlock = await profilesService.switch({ profileId: "profile-other-adult", pin: "5678" }, "user-1");

		await expect(
			profilesService.switch({ profileId: "profile-adult" }, "user-1", {
				activeProfileId: "profile-kids",
				unlockToken: otherUnlock.unlockToken ?? undefined,
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.switch_locked" });
	});

	test("applies the normal PIN rule when switching between kids profiles", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids", pin: await kidsPinHash() });
		await seedProfile({
			id: "profile-kids-target",
			userId: "user-1",
			name: "Other Kids",
			policyId: "policy-kids",
			pin: await hashProfilePin("1234"),
		});

		await expect(
			profilesService.switch({ profileId: "profile-kids-target" }, "user-1", { activeProfileId: "profile-kids" }),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.pin_invalid" });
	});

	test("keeps the target PIN rule for adults with an active profile", async () => {
		await seedProfile({ id: "profile-active-adult", userId: "user-1", name: "Main" });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult", pin: await hashProfilePin("1234") });

		await expect(
			profilesService.switch({ profileId: "profile-adult" }, "user-1", { activeProfileId: "profile-active-adult" }),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.pin_invalid" });
	});

	test("lets an adult switch with the target PIN even while another profile is active", async () => {
		await seedProfile({ id: "profile-active-adult", userId: "user-1", name: "Main" });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult", pin: await hashProfilePin("1234") });

		const opened = await profilesService.switch({ profileId: "profile-adult", pin: "1234" }, "user-1", {
			activeProfileId: "profile-active-adult",
		});

		expect(opened).toMatchObject({ success: true, profileId: "profile-adult" });
	});
});

describe("profilesService.switch unlock token session binding", () => {
	test("refuses a proof issued for another session", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids", pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult", pin: await hashProfilePin("1234") });
		const earlierUnlock = await profilesService.switch({ profileId: "profile-adult", pin: "1234" }, "user-1", { sessionId: "session-1" });

		await expect(
			profilesService.switch({ profileId: "profile-adult" }, "user-1", {
				activeProfileId: "profile-kids",
				unlockToken: earlierUnlock.unlockToken ?? undefined,
				sessionId: "session-2",
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.switch_locked" });
	});
});

describe("profilesService.create", () => {
	test("refuses a name longer than 100 characters and stores no profile", async () => {
		await expect(profilesService.create({ name: "a".repeat(101) }, undefined, "user-1")).rejects.toMatchObject({
			category: "validation",
			code: "profile.name_too_long",
		});
		expect(await selectProfiles(db.client())).toEqual([]);
	});

	test("refuses an avatar that is a script URL and stores no profile", async () => {
		await expect(
			profilesService.create({ name: "Alex", avatarUrl: "data:text/html;base64,PHNjcmlwdD4=" }, undefined, "user-1"),
		).rejects.toMatchObject({
			category: "validation",
			code: "profile.avatar_url_invalid",
		});
		expect(await selectProfiles(db.client())).toEqual([]);
	});

	test("accepts a local image path as the avatar", async () => {
		await profilesService.create({ name: "Alex", avatarUrl: "/v1/images/avatar-1" }, undefined, "user-1");

		expect((await selectProfiles(db.client())).map((row) => row.avatarUrl)).toEqual(["/v1/images/avatar-1"]);
	});

	test("stores the policy given at creation", async () => {
		const profile = await profilesService.create({ name: "Kids", policyId: "policy-kids" }, undefined, "user-1");

		expect((await storedProfile(profile.id))?.policyId).toBe("policy-kids");
	});

	test("creates the profile's system default list alongside the profile", async () => {
		const profile = await profilesService.create({ name: "Alex" }, undefined, "user-1");

		const lists = (await selectPlaylists(db.client())).filter((row) => row.profileId === profile.id);
		expect(lists).toHaveLength(1);
		expect(lists[0]).toMatchObject({ kind: "watchlist", name: null, autoRemoveWatched: true });
	});

	test("refuses a policy id that names no policy and stores no profile", async () => {
		await expect(profilesService.create({ name: "Kids", policyId: "policy-missing" }, undefined, "user-1")).rejects.toMatchObject({
			category: "validation",
			code: "profile.policy_unknown",
		});
		expect(await selectProfiles(db.client())).toEqual([]);
	});

	test("answers profile.name_conflict when creating a profile with a sibling's name", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex" });

		await expect(profilesService.create({ name: "Alex" }, undefined, "user-1")).rejects.toMatchObject({
			category: "conflict",
			code: "profile.name_conflict",
		});
		expect(await selectProfiles(db.client())).toHaveLength(1);
	});

	test("downloads an external avatar and persists the local copy", async () => {
		stubs.push(
			stubMethod(imageProcessingService, "replaceProfileAvatarFromUrl", () => Promise.resolve({ avatarUrl: "/v1/images/local-avatar" })),
		);

		const profile = await profilesService.create({ name: "Alex", avatarUrl: "https://example.com/avatar.png" }, undefined, "user-1");

		expect((await storedProfile(profile.id))?.avatarUrl).toBe("/v1/images/local-avatar");
	});

	test("refuses to create a profile while the active profile's policy blocks creation", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });

		await expect(profilesService.create({ name: "Alex" }, undefined, "user-1", { activeProfileId: "kids" })).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.creation_blocked",
		});
		expect((await selectProfiles(db.client())).map((row) => row.name)).toEqual(["Kids"]);
	});

	test("a parent profile keeps creating profiles while a sibling's policy blocks creation", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
		await seedProfile({ id: "parent", userId: "user-1", name: "Parent" });

		await profilesService.create({ name: "Alex" }, undefined, "user-1", { activeProfileId: "parent" });

		expect((await selectProfiles(db.client())).map((row) => row.name).toSorted()).toEqual(["Alex", "Kids", "Parent"]);
	});
});

describe("profilesService.create switch-locked guard", () => {
	test("refuses an unrestricted profile created by a switch-locked profile and stores nothing", async () => {
		await seedLockedCreationPolicies();
		await seedProfile({ id: "locked", userId: "user-1", name: "Locked", policyId: "policy-locked" });

		await expect(
			profilesService.create({ name: "Escape", pin: "1234", policyId: null }, undefined, "user-1", { activeProfileId: "locked" }),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.management_restricted" });
		expect((await selectProfiles(db.client())).map((row) => row.name)).toEqual(["Locked"]);
	});

	test("refuses a less restricted locked profile created by a switch-locked profile and stores nothing", async () => {
		await seedLockedCreationPolicies();
		await seedProfile({ id: "locked", userId: "user-1", name: "Locked", policyId: "policy-locked" });

		await expect(
			profilesService.create({ name: "Broader", pin: "1234", policyId: "policy-broader" }, undefined, "user-1", {
				activeProfileId: "locked",
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.management_restricted" });
		expect((await selectProfiles(db.client())).map((row) => row.name)).toEqual(["Locked"]);
	});

	test("allows a profile created under the active switch-locked profile's own policy", async () => {
		await seedLockedCreationPolicies();
		await seedProfile({ id: "locked", userId: "user-1", name: "Locked", policyId: "policy-locked" });

		const created = await profilesService.create({ name: "Sibling", pin: "1234", policyId: "policy-locked" }, undefined, "user-1", {
			activeProfileId: "locked",
		});

		expect((await storedProfile(created.id))?.policyId).toBe("policy-locked");
	});

	test("allows a more restrictive profile created by a switch-locked profile", async () => {
		await seedLockedCreationPolicies();
		await seedProfile({ id: "locked", userId: "user-1", name: "Locked", policyId: "policy-locked" });

		const created = await profilesService.create({ name: "Tiny", pin: "1234", policyId: "policy-stricter" }, undefined, "user-1", {
			activeProfileId: "locked",
		});

		expect((await storedProfile(created.id))?.policyId).toBe("policy-stricter");
	});
});

describe("profilesService sibling preference and avatar writes", () => {
	test("refuses preference updates to a sibling profile from a restricted profile and changes nothing", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
		await seedProfile({ id: "parent", userId: "user-1", name: "Parent" });
		await insertProfilePreferenceOverrides(db.client(), [{ profileId: "parent", key: "theme", value: "dark" }]);

		await expect(
			profilesService.updatePreferences("parent", { theme: "light" }, "user-1", { activeProfileId: "kids" }),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.management_restricted" });
		expect(await overridesOf("parent")).toEqual([["theme", "dark"]]);
	});

	test("refuses a preference reset of a sibling profile from a restricted profile and changes nothing", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
		await seedProfile({ id: "parent", userId: "user-1", name: "Parent" });
		await insertProfilePreferenceOverrides(db.client(), [{ profileId: "parent", key: "theme", value: "dark" }]);

		await expect(profilesService.resetPreferences("parent", "user-1", { activeProfileId: "kids" })).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.management_restricted",
		});
		expect(await overridesOf("parent")).toEqual([["theme", "dark"]]);
	});

	test("refuses copying preferences onto a sibling profile from a restricted profile and changes nothing", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
		await seedProfile({ id: "parent", userId: "user-1", name: "Parent" });
		await insertProfilePreferenceOverrides(db.client(), [
			{ profileId: "kids", key: "theme", value: "light" },
			{ profileId: "parent", key: "theme", value: "dark" },
		]);

		await expect(profilesService.copyPreferences("parent", "kids", "user-1", { activeProfileId: "kids" })).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.management_restricted",
		});
		expect(await overridesOf("parent")).toEqual([["theme", "dark"]]);
	});

	test("refuses an avatar upload to a sibling profile from a restricted profile and changes nothing", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
		await seedProfile({ id: "parent", userId: "user-1", name: "Parent", avatarUrl: "/v1/images/old.png" });

		await expect(
			profilesService.uploadAvatar("parent", new File(["avatar"], "avatar.png", { type: "image/png" }), "user-1", {
				activeProfileId: "kids",
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.management_restricted" });
		expect((await storedProfile("parent"))?.avatarUrl).toBe("/v1/images/old.png");
	});

	test("a restricted profile updates its own preferences", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });

		const updated = await profilesService.updatePreferences("kids", { theme: "dark" }, "user-1", { activeProfileId: "kids" });

		expect(updated.theme).toBe("dark");
		expect(await overridesOf("kids")).toEqual([["theme", "dark"]]);
	});

	test("a restricted profile resets its own preferences", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
		await insertProfilePreferenceOverrides(db.client(), [{ profileId: "kids", key: "theme", value: "dark" }]);

		await profilesService.resetPreferences("kids", "user-1", { activeProfileId: "kids" });

		expect(await overridesOf("kids")).toEqual([]);
	});

	test("a restricted profile uploads its own avatar", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
		stubs.push(
			stubMethod(imageUploadService, "upload", () =>
				Promise.resolve({
					localPath: "/tmp/avatar.webp",
					contentType: "image/webp",
					width: 64,
					height: 64,
					fileSize: 10,
					sourceHash: "abc",
				}),
			),
			stubMethod(imageProcessingService, "replaceProfileAvatarWithUpload", () =>
				Promise.resolve({ imageId: "image-1", avatarUrl: "/v1/images/avatar-uploaded" }),
			),
		);

		const uploaded = await profilesService.uploadAvatar("kids", new File(["avatar"], "avatar.png", { type: "image/png" }), "user-1", {
			activeProfileId: "kids",
		});

		expect(uploaded).toEqual({ avatarUrl: "/v1/images/avatar-uploaded" });
	});

	test("an unrestricted profile updates a sibling profile's preferences", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
		await seedProfile({ id: "parent", userId: "user-1", name: "Parent" });

		const updated = await profilesService.updatePreferences("kids", { theme: "light" }, "user-1", { activeProfileId: "parent" });

		expect(updated.theme).toBe("light");
		expect(await overridesOf("kids")).toEqual([["theme", "light"]]);
	});
});

describe("profilesService.update", () => {
	test("answers profile.name_conflict when renaming onto a sibling's name", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex" });
		await seedProfile({ id: "profile-2", userId: "user-1", name: "Kids" });

		await expect(profilesService.update("profile-1", { name: "Kids" }, undefined, "user-1")).rejects.toMatchObject({
			category: "conflict",
			code: "profile.name_conflict",
		});
		expect((await storedProfile("profile-1"))?.name).toBe("Alex");
	});

	test("removes the PIN and the avatar when they are sent as null", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex", pin: await kidsPinHash(), avatarUrl: "/v1/images/old.png" });

		await profilesService.update("profile-1", { pin: null, avatarUrl: null }, undefined, "user-1", { activeProfileId: "profile-1" });

		expect(await storedProfile("profile-1")).toMatchObject({ pin: null, avatarUrl: null });
	});

	test("refuses removing a PIN without an active profile on a PIN-protected account", async () => {
		const pin = await kidsPinHash();
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex", pin });

		await expect(profilesService.update("profile-1", { pin: null }, undefined, "user-1")).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.management_restricted",
		});
		expect((await storedProfile("profile-1"))?.pin).toBe(pin);
	});

	test("refuses a rename longer than 100 characters and keeps the stored name", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex" });

		await expect(profilesService.update("profile-1", { name: "b".repeat(101) }, undefined, "user-1")).rejects.toMatchObject({
			category: "validation",
			code: "profile.name_too_long",
		});
		expect((await storedProfile("profile-1"))?.name).toBe("Alex");
	});

	test("refuses a script URL as the avatar and keeps the stored avatar", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex", avatarUrl: "/v1/images/old.png" });

		await expect(
			profilesService.update("profile-1", { avatarUrl: "data:text/html,<script>alert(1)</script>" }, undefined, "user-1"),
		).rejects.toMatchObject({
			category: "validation",
			code: "profile.avatar_url_invalid",
		});
		expect((await storedProfile("profile-1"))?.avatarUrl).toBe("/v1/images/old.png");
	});

	test("an unrestricted active profile releases another profile from its policy", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
		await seedProfile({ id: "parent", userId: "user-1", name: "Parent" });

		await profilesService.update("kids", { policyId: null }, undefined, "user-1", { activeProfileId: "parent" });

		expect((await storedProfile("kids"))?.policyId).toBeNull();
	});

	test("a restricted profile cannot lift its own policy", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });

		await expect(
			profilesService.update("kids", { policyId: null }, undefined, "user-1", { activeProfileId: "kids" }),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.management_restricted" });
		expect((await storedProfile("kids"))?.policyId).toBe("policy-kids");
	});

	test("a restricted profile cannot set another profile's PIN", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
		const parentPin = await kidsPinHash();
		await seedProfile({ id: "parent", userId: "user-1", name: "Parent", pin: parentPin });

		await expect(profilesService.update("parent", { pin: "1111" }, undefined, "user-1", { activeProfileId: "kids" })).rejects.toMatchObject(
			{ category: "forbidden", code: "profile.management_restricted" },
		);
		expect((await storedProfile("parent"))?.pin).toBe(parentPin);
	});

	test("a restricted profile may still rename itself", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });

		await profilesService.update("kids", { name: "Dino" }, undefined, "user-1", { activeProfileId: "kids" });

		expect(await storedProfile("kids")).toMatchObject({ name: "Dino", policyId: "policy-kids" });
	});

	test("releasing a policy without an active profile is refused", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });

		await expect(profilesService.update("kids", { policyId: null }, undefined, "user-1")).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.policy_change_needs_profile",
		});
		expect((await storedProfile("kids"))?.policyId).toBe("policy-kids");
	});

	test("keeps the PIN and the avatar when an update leaves them out", async () => {
		const pin = await kidsPinHash();
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex", pin, avatarUrl: "/v1/images/old.png" });

		await profilesService.update("profile-1", { name: "Renamed" }, undefined, "user-1", { activeProfileId: "profile-1" });

		expect(await storedProfile("profile-1")).toMatchObject({ name: "Renamed", pin, avatarUrl: "/v1/images/old.png" });
	});
});

describe("profilesService.update realtime scope", () => {
	test("a PIN write ends the profile's realtime sockets so they re-handshake", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex" });
		await seedProfile({ id: "profile-2", userId: "user-1", name: "Kids" });
		const changed = connectSocketDouble("conn-pin-changed", "user-1", "session-1", "profile-1");
		const untouched = connectSocketDouble("conn-pin-untouched", "user-1", "session-1", "profile-2");

		await profilesService.update("profile-1", { pin: "1234" }, undefined, "user-1", { activeProfileId: "profile-1" });

		expect(changed.closed).toBe(true);
		expect(untouched.closed).toBe(false);
	});

	test("a policy change ends the profile's realtime sockets so they re-handshake", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex" });
		await seedProfile({ id: "profile-2", userId: "user-1", name: "Kids" });
		const changed = connectSocketDouble("conn-policy-changed", "user-1", "session-1", "profile-1");
		const untouched = connectSocketDouble("conn-policy-untouched", "user-1", "session-1", "profile-2");

		await profilesService.update("profile-1", { policyId: "policy-kids" }, undefined, "user-1", { activeProfileId: "profile-1" });

		expect(changed.closed).toBe(true);
		expect(untouched.closed).toBe(false);
	});

	test("a rename leaves the profile's realtime sockets connected", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex" });
		const socket = connectSocketDouble("conn-rename", "user-1", "session-1", "profile-1");

		await profilesService.update("profile-1", { name: "Renamed" }, undefined, "user-1", { activeProfileId: "profile-1" });

		expect(socket.closed).toBe(false);
	});
});

describe("profilesService.delete downloads", () => {
	test("removes the deleted profile's downloads before the profile row goes", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids" });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult" });
		const calls: string[][] = [];
		stubs.push(
			stubMethod(downloadsService, "deleteAllForProfiles", (profileIds) => {
				calls.push([...profileIds]);

				return Promise.resolve();
			}),
		);

		await profilesService.delete("profile-kids", "user-1");

		expect(calls).toEqual([["profile-kids"]]);
		expect(await storedProfile("profile-kids")).toBeUndefined();
	});
});

describe("profilesService.delete", () => {
	test("refuses deleting a profile without an active profile on a PIN-protected account", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex", pin: await kidsPinHash() });
		await seedProfile({ id: "profile-open", userId: "user-1", name: "Open" });

		await expect(profilesService.delete("profile-open", "user-1")).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.management_restricted",
		});
		expect((await storedProfile("profile-open"))?.name).toBe("Open");
	});

	test("a locked selected profile cannot create or manage profiles", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex", pin: await kidsPinHash() });

		await expect(
			profilesService.create({ name: "Escape" }, undefined, "user-1", { activeProfileId: "profile-1", profileLocked: true }),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.management_restricted" });
		await expect(
			profilesService.update("profile-1", { pin: null }, undefined, "user-1", {
				activeProfileId: "profile-1",
				profileLocked: true,
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.management_restricted" });
		expect((await selectProfiles(db.client())).map((row) => row.name)).toEqual(["Alex"]);
	});

	test("deleting a profile ends its streams and leaves the sibling profile's streams playing", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids" });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult" });
		const decision = createMockPlaybackDecision({ mode: "direct-stream", videoTranscode: false, audioTranscode: false, reason: "test" });
		for (const [sessionId, profileId] of [
			["delete-profile-kids-stream", "profile-kids"],
			["delete-profile-adult-stream", "profile-adult"],
		] as const) {
			streamingManager.registerSession(sessionId, {
				mediaFileId: "media-1",
				profileId,
				decision,
				inputPath: "/media/a.mkv",
			});
			streamingManager.setSessionContext(sessionId, {
				userId: "user-1",
				input: {},
				signature: "sig",
				subtitleLanguage: null,
				subtitlesEnabled: false,
				forcedSubtitlesOnly: false,
				subtitleId: null,
				subtitleStreamIndex: null,
				subtitleType: null,
			});
		}

		try {
			await profilesService.delete("profile-kids", "user-1");

			expect(await storedProfile("profile-kids")).toBeUndefined();
			expect(streamingManager.getSessionAccess("delete-profile-kids-stream")).toBeUndefined();
			expect(streamingManager.getSessionAccess("delete-profile-adult-stream")).toEqual({
				mediaFileId: "media-1",
				profileId: "profile-adult",
			});
		} finally {
			await streamingManager.discardSession("delete-profile-adult-stream");
		}
	});
});
