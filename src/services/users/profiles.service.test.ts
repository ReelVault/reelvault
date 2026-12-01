import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { env } from "@/config/env.config";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { hashProfilePin } from "@/utils/crypto.utils";
import { verifyProfileUnlock } from "@/utils/profile-unlock.utils";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { insertProfiles, insertUsers, type ProfileInsert, type ProfileRow, selectProfiles } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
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

beforeEach(async () => {
	for (const key of ATTEMPT_KEYS) clearWrongPins(key);
	await seedAccounts();
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const key of ATTEMPT_KEYS) clearWrongPins(key);
});

describe("profilesService.hasPin", () => {
	test("refuses to say whether another account's profile has a PIN", async () => {
		await seedProfile({ id: "profile-other", userId: "user-2", name: "NotMine" });

		await expect(profilesService.hasPin("profile-other", "user-1")).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.not_owned",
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

		const opened = await profilesService.switch({ profileId: "profile-kids", pin: "2468" }, "user-1");

		expect(opened).toMatchObject({ success: true, profileId: "profile-kids" });
		expect(verifyProfileUnlock(opened.unlockToken ?? undefined, env.BETTER_AUTH_SECRET)).toMatchObject({ profileId: "profile-kids" });
	});

	test("refuses a profile that belongs to another account", async () => {
		await seedProfile({ id: "profile-other", userId: "user-2", name: "NotMine" });

		await expect(profilesService.switch({ profileId: "profile-other" }, "user-1")).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.not_owned",
		});
	});
});

describe("profilesService.switch kids guard", () => {
	test("refuses to leave a kids profile without the target PIN", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", kids: true, pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult", pin: await hashProfilePin("1234") });

		await expect(
			profilesService.switch({ profileId: "profile-adult" }, "user-1", { activeProfileId: "profile-kids" }),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.kids_switch_locked" });
	});

	test("needs a PIN on the target before a kids profile may be left", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", kids: true, pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult" });

		await expect(
			profilesService.switch({ profileId: "profile-adult" }, "user-1", { activeProfileId: "profile-kids" }),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.pin_required" });
	});

	test("leaves a kids profile with the target PIN", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", kids: true, pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult", pin: await hashProfilePin("1234") });

		const opened = await profilesService.switch({ profileId: "profile-adult", pin: "1234" }, "user-1", { activeProfileId: "profile-kids" });

		expect(opened).toMatchObject({ success: true, profileId: "profile-adult" });
		expect(verifyProfileUnlock(opened.unlockToken ?? undefined, env.BETTER_AUTH_SECRET)).toMatchObject({ profileId: "profile-adult" });
	});

	test("leaves a kids profile with a proof already issued for the target", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", kids: true, pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult", pin: await hashProfilePin("1234") });
		const earlierUnlock = await profilesService.switch({ profileId: "profile-adult", pin: "1234" }, "user-1");

		const opened = await profilesService.switch({ profileId: "profile-adult" }, "user-1", {
			activeProfileId: "profile-kids",
			unlockToken: earlierUnlock.unlockToken ?? undefined,
		});

		expect(opened.success).toBe(true);
	});

	test("refuses a proof issued for a different profile", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", kids: true, pin: await kidsPinHash() });
		await seedProfile({ id: "profile-adult", userId: "user-1", name: "Adult", pin: await hashProfilePin("1234") });
		await seedProfile({ id: "profile-other-adult", userId: "user-1", name: "Other", pin: await hashProfilePin("5678") });
		const otherUnlock = await profilesService.switch({ profileId: "profile-other-adult", pin: "5678" }, "user-1");

		await expect(
			profilesService.switch({ profileId: "profile-adult" }, "user-1", {
				activeProfileId: "profile-kids",
				unlockToken: otherUnlock.unlockToken ?? undefined,
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.kids_switch_locked" });
	});

	test("applies the normal PIN rule when switching between kids profiles", async () => {
		await seedProfile({ id: "profile-kids", userId: "user-1", name: "Kids", kids: true, pin: await kidsPinHash() });
		await seedProfile({ id: "profile-kids-target", userId: "user-1", name: "Other Kids", kids: true, pin: await hashProfilePin("1234") });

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

	test("stores the kids flag given at creation and returns it", async () => {
		const profile = await profilesService.create({ name: "Kids", kids: true }, undefined, "user-1");

		expect(profile.kids).toBe(true);
		expect((await storedProfile(profile.id))?.kids).toBe(true);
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

	test("refuses to create a profile when an existing profile blocks creation", async () => {
		await seedProfile({ id: "blocked", userId: "user-1", name: "Restricted", blockProfileCreation: true });

		await expect(profilesService.create({ name: "Alex" }, undefined, "user-1")).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.creation_blocked",
		});
		expect((await selectProfiles(db.client())).map((row) => row.name)).toEqual(["Restricted"]);
	});

	test("keeps creation open for a kids profile with no explicit block column", async () => {
		await seedProfile({ id: "kids", userId: "user-1", name: "Kids", kids: true });

		const created = await profilesService.create({ name: "Alex" }, undefined, "user-1");

		expect(created.name).toBe("Alex");
		expect((await selectProfiles(db.client())).map((row) => row.name)).toEqual(["Kids", "Alex"]);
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

		await profilesService.update("profile-1", { pin: null, avatarUrl: null }, undefined, "user-1");

		expect(await storedProfile("profile-1")).toMatchObject({ pin: null, avatarUrl: null });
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

	test("changes a kids profile back to a regular profile", async () => {
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Kids", kids: true });

		const updated = await profilesService.update("profile-1", { kids: false }, undefined, "user-1");

		expect(updated.kids).toBe(false);
		expect((await storedProfile("profile-1"))?.kids).toBe(false);
	});

	test("keeps the PIN and the avatar when an update leaves them out", async () => {
		const pin = await kidsPinHash();
		await seedProfile({ id: "profile-1", userId: "user-1", name: "Alex", pin, avatarUrl: "/v1/images/old.png" });

		await profilesService.update("profile-1", { name: "Renamed" }, undefined, "user-1");

		expect(await storedProfile("profile-1")).toMatchObject({ name: "Renamed", pin, avatarUrl: "/v1/images/old.png" });
	});
});
