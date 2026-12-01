import { afterEach, expect, test } from "bun:test";
import type { User } from "@reelvault/sdk/common";
import { systemSettingsStore } from "@/config/system-settings.store";
import { profilesRepository } from "@/repositories/profiles.repository";
import { healthService } from "@/services/server/health.service";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { buildBootstrap } from "./bootstrap.service";

const db = useTestDatabase();
const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

const NOW = new Date("2026-01-01T00:00:00.000Z");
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

/** The health probe touches ffmpeg and the host filesystem; bootstrap only reads its status. */
function stubHealth(): void {
	stubs.push(stubMethod(healthService, "check", () => Promise.resolve({ status: "ok" })));
}

async function seedProfile(values: { id: string; name: string; kids?: boolean; blockPlayback?: boolean; blockProfileCreation?: boolean }) {
	await insertUsers(db.client(), { id: user.id, name: user.name, email: user.email, emailVerified: true });
	await insertProfiles(db.client(), { userId: user.id, ...values });
	const profile = await profilesRepository.findByPrimaryId({ primaryId: values.id });
	if (!profile) throw new Error(`Profile ${values.id} was not stored`);

	return profile;
}

test("publishes a playback block as a session hint and hides playback navigation", async () => {
	stubHealth();
	const profile = await seedProfile({ id: "locked", name: "Locked", blockPlayback: true });

	const bootstrap = await buildBootstrap(user, profile);

	expect(bootstrap.session?.profilePolicy).toEqual({
		ceiling: "unrestricted",
		includeUnrated: true,
		blockPlayback: true,
		blockProfileCreation: false,
	});
	// The bootstrap response schema keeps declared fields; this is the hint a client receives.
	expect(bootstrap.session?.profile).toMatchObject({
		ratingCeiling: "unrestricted",
		blockPlayback: true,
		blockProfileCreation: false,
	});
	expect(bootstrap.navigation.user).toEqual(["watchlist"]);
	expect(bootstrap.navigation.hidden).toContain("player");
});

test("a kids profile without explicit columns keeps the preset and offers playback", async () => {
	stubHealth();
	systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");
	systemSettingsStore.setRuntimeValue("profiles.kids.includeUnrated", false);
	const profile = await seedProfile({ id: "kids", name: "Kids", kids: true });

	const bootstrap = await buildBootstrap(user, profile);

	expect(bootstrap.session?.profilePolicy).toEqual({
		ceiling: "PG",
		includeUnrated: false,
		blockPlayback: false,
		blockProfileCreation: false,
	});
	expect(bootstrap.session?.profile).toMatchObject({
		ratingCeiling: "PG",
		blockPlayback: false,
		blockProfileCreation: false,
	});
	expect(bootstrap.navigation.user).toContain("player");
	expect(bootstrap.navigation.hidden).not.toContain("player");
});

test("an anonymous bootstrap carries no policy hint", async () => {
	stubHealth();

	const bootstrap = await buildBootstrap(null, null);

	expect(bootstrap.session).toBeNull();
	expect(bootstrap.navigation.user).toEqual([]);
});
