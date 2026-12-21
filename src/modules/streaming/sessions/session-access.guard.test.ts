// awaits: sequential-file — profiles and media rows are written before each check
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { checkPropertyAsync, custom } from "../../../../tests/helpers/property.helper";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { assertSegmentAccess } from "./session-access.guard";

const { client } = useTestDatabase();
let mediaFileId = "";

beforeEach(async () => {
	for (const id of ["profile-blocked", "profile-free"]) profilesRepository.invalidateCached(id);
	await insertUsers(client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await insertProfilePolicies(client(), { id: "policy-block", name: "No playback", rules: { "playback.block": true } });
	await insertProfiles(client(), [
		{ id: "profile-blocked", userId: "user-1", name: "Blocked", policyId: "policy-block" },
		{ id: "profile-free", userId: "user-1", name: "Free" },
	]);
	mediaFileId = await insertMovieMediaFile(client(), "/media/film.mkv", "movie-film");
});

afterEach(() => {
	for (const id of ["profile-blocked", "profile-free", "profile-cache-hit"]) profilesRepository.invalidateCached(id);
});

describe("assertSegmentAccess", () => {
	test("refuses every segment of a session whose profile may no longer play, and keeps serving an unrestricted one", async () => {
		const blocked = { mediaFileId, profileId: "profile-blocked" };

		await expect(assertSegmentAccess(blocked, "session-blocked", "user-1")).rejects.toMatchObject({ code: "profile.playback_blocked" });
		await expect(assertSegmentAccess(blocked, "session-blocked", "user-1")).rejects.toMatchObject({ code: "profile.playback_blocked" });
		await expect(assertSegmentAccess({ mediaFileId, profileId: "profile-free" }, "session-free", "user-1")).resolves.toBeUndefined();
	});

	test("a cached segment allow does not re-run the access check within five seconds, and does again after it expires", async () => {
		await insertProfiles(client(), [{ id: "profile-cache-hit", userId: "user-1", name: "Cache Hit" }]);
		const session = { mediaFileId, profileId: "profile-cache-hit" };

		await expect(assertSegmentAccess(session, "session-cache-hit", "user-1")).resolves.toBeUndefined();

		await client().update(schema.profiles).set({ policyId: "policy-block" }).where(eq(schema.profiles.id, "profile-cache-hit"));
		profilesRepository.invalidateCached("profile-cache-hit");

		// The loader would now refuse, so an allow here proves the cached check was reused.
		await expect(assertSegmentAccess(session, "session-cache-hit", "user-1")).resolves.toBeUndefined();

		setSystemTime(new Date(Date.now() + 5_001));
		await expect(assertSegmentAccess(session, "session-cache-hit", "user-1")).rejects.toMatchObject({ code: "profile.playback_blocked" });
		setSystemTime();
	});
});

type ToggleOperation = { kind: "block" } | { kind: "unblock" } | { kind: "request" } | { kind: "advance"; ms: number };

test("a successful segment check is reused for at most five seconds, while a refusal is never cached", async () => {
	const PROFILE_ID = "profile-toggle";
	await insertProfiles(client(), [{ id: PROFILE_ID, userId: "user-1", name: "Toggle" }]);
	const setBlocked = async (blocked: boolean): Promise<void> => {
		await client()
			.update(schema.profiles)
			.set({ policyId: blocked ? "policy-block" : null })
			.where(eq(schema.profiles.id, PROFILE_ID));
		profilesRepository.invalidateCached(PROFILE_ID);
	};
	let now = Date.now();
	let runIndex = 0;

	await checkPropertyAsync(
		custom((random) => ({
			operations: Array.from({ length: 20 }, (_, index): ToggleOperation => {
				if (index % 4 === 3) return { kind: "request" };
				const pick = Math.floor(random() * 10);
				if (pick < 3) return { kind: "block" };
				if (pick < 5) return { kind: "unblock" };

				return { kind: "advance", ms: Math.floor(random() * 6_000) };
			}),
		})),
		async ({ operations }) => {
			runIndex += 1;
			now = Date.now();
			setSystemTime(new Date(now));
			await setBlocked(false);
			let blocked = false;
			let lastSuccess: number | undefined;
			const sessionId = `session-toggle-${runIndex}`;

			for (const operation of operations) {
				switch (operation.kind) {
					case "block":
						blocked = true;
						await setBlocked(true);
						break;
					case "unblock":
						blocked = false;
						await setBlocked(false);
						break;
					case "advance":
						now += operation.ms;
						setSystemTime(new Date(now));
						break;
					case "request": {
						const cached = lastSuccess !== undefined && now - lastSuccess <= 5_000;
						const expected = cached || !blocked;
						let outcome: "allowed" | "refused";
						try {
							await assertSegmentAccess({ mediaFileId, profileId: PROFILE_ID }, sessionId, "user-1");
							outcome = "allowed";
						} catch {
							outcome = "refused";
						}

						expect(outcome).toBe(expected ? "allowed" : "refused");
						if (!cached && outcome === "allowed") lastSuccess = now;
						break;
					}
					default:
						throw new Error(`Unhandled operation: ${JSON.stringify(operation)}`);
				}
			}
		},
		{ runs: 5, seed: 0x5345474d },
	);
	setSystemTime();
});
