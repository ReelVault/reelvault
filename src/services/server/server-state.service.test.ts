import { afterEach, expect, test } from "bun:test";

import type { User } from "@reelvault/sdk/common";

import { systemSettingsStore } from "@/config/system-settings.store";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";

import type { MethodStub } from "../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { serverStateService } from "./server-state.service";

const db = useTestDatabase();
const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

const NOW = "2026-01-01T00:00:00.000Z";
const user: User = {
	id: "user-1",
	name: "Ada",
	email: "ada@example.com",
	emailVerified: true,
	image: null,
	role: "user",
	banned: false,
	banReason: null,
	banExpires: null,
	twoFactorEnabled: false,
	sessionLifetimeSeconds: null,
	sessionIdleSeconds: null,
	createdAt: NOW,
	updatedAt: NOW,
};

/** The health probe touches ffmpeg and the host filesystem; the server state only reads its status. */
async function seedProfile(values: { id: string; name: string }, rules?: Record<string, unknown>) {
	await insertUsers(db.client(), { id: user.id, name: user.name, email: user.email, emailVerified: true });
	if (rules) await insertProfilePolicies(db.client(), { id: `policy-${values.id}`, name: `Policy ${values.name}`, rules });
	await insertProfiles(db.client(), { userId: user.id, ...values, policyId: rules ? `policy-${values.id}` : null });
	const profile = await profilesRepository.findByPrimaryId({ primaryId: values.id });
	if (!profile) throw new Error(`Profile ${values.id} was not stored`);

	return profile;
}

test("a policy that blocks playback hides the player and remote pages", async () => {
	const profile = await seedProfile({ id: "locked", name: "Locked" }, { "playback.block": true });

	const navigation = await serverStateService.getMeNavigation(user, profile);

	expect(navigation.hidden).toContain("player");
	expect(navigation.hidden).toContain("remote");
	expect(navigation.hidden).not.toContain("library");
	expect(navigation.user).not.toContain("player");
	expect(navigation.user).not.toContain("remote");
	expect(navigation.user).toContain("downloads");
});

test("a policy that blocks downloads hides the downloads page", async () => {
	const profile = await seedProfile({ id: "no-downloads", name: "NoDownloads" }, { "downloads.block": true });

	const navigation = await serverStateService.getMeNavigation(user, profile);

	expect(navigation.hidden).toContain("downloads");
	expect(navigation.user).not.toContain("downloads");
	expect(navigation.user).toContain("player");
	expect(navigation.user).toContain("remote");
});

test("a rating policy leaves the player available", async () => {
	const profile = await seedProfile(
		{ id: "kids", name: "Kids" },
		{ "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	);

	const navigation = await serverStateService.getMeNavigation(user, profile);

	expect(navigation.user).toContain("player");
	expect(navigation.hidden).not.toContain("player");
});

test("an admin account acting as a switch-locked profile is offered no admin permissions or pages", async () => {
	const admin: User = { ...user, role: "admin" };
	const locked = await seedProfile({ id: "kids", name: "Kids" }, { "profiles.lockSwitching": true });

	const permissions = await serverStateService.getMePermissions(admin, locked);
	const navigation = await serverStateService.getMeNavigation(admin, locked);

	expect(permissions.permissions).toEqual(["playback.play", "playlists.manage.own"]);
	expect(navigation.admin).toEqual([]);
	expect(navigation.hidden).toContain("admin.settings");
});

test("a locked selected profile offers an admin only user permissions and pages", async () => {
	const admin: User = { ...user, role: "admin" };

	const permissions = await serverStateService.getMePermissions(admin, null, true);
	const navigation = await serverStateService.getMeNavigation(admin, null, true);

	expect(permissions.permissions).toEqual(["playback.play", "playlists.manage.own"]);
	expect(permissions.profileSelectionRequired).toBe(true);
	expect(navigation.admin).toEqual([]);
});

test("a caller without a profile must pick one", async () => {
	const permissions = await serverStateService.getMePermissions(user, null);

	expect(permissions.profileSelectionRequired).toBe(true);
});

test("the setup next step follows the caller", async () => {
	const profile = await seedProfile({ id: "p1", name: "P1" });

	expect((await serverStateService.getSetupState(null, null)).next).toBe("login");
	expect((await serverStateService.getSetupState(user, null)).next).toBe("profiles");
	expect((await serverStateService.getSetupState(user, profile)).next).toBe("app");
});
