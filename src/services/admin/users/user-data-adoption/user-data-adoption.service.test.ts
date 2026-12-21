import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import type { AdminAuditRecord } from "@/services/admin/audit/audit-context.types";

import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import {
	insertProfiles,
	insertVerifiedUser,
	selectPlaybackProgress,
	selectPlaylistItems,
	selectPlaylists,
	selectProfilePreferenceOverrides,
	selectProfileStreamPrefs,
	selectWatchedHistory,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adoptUserData } from "./user-data-adoption.service";
import {
	ADOPTION_CODES,
	type AdoptionItem,
	type AdoptionPlan,
	emptyTotals,
	type PreparedAdoptionRow,
	USER_DATA_ADOPTION_FORMAT,
	USER_DATA_ADOPTION_FORMAT_VERSION,
	type UserDataAdoptionManifest,
} from "./user-data-adoption.types";

const audits: AdminAuditRecord[] = [];
const invalidations: Array<{ profileId: string; scope: string }> = [];
const activeStubs: MethodStub[] = [];
let planned: { plan: AdoptionPlan; rows: PreparedAdoptionRow[] } | undefined;

mockModuleWithRealExports("@/services/admin/users/user-data-adoption/user-data-adoption.planner", {
	planUserDataAdoption: () => {
		if (!planned) return Promise.reject(new Error("No plan was stubbed for this test"));

		return Promise.resolve(planned);
	},
});
mockModuleWithRealExports("@/services/admin/audit/admin-audit.service", {
	recordAuditSafe: (entry: AdminAuditRecord) => audits.push(entry),
});
mockModuleWithRealExports("@/services/users/profiles/cache-invalidation.cache", {
	invalidateProfileCaches: (profileId: string, scope: string) => invalidations.push({ profileId, scope }),
});

afterAll(() => restoreModuleMocks());

const { client } = useTestDatabase();

function manifestFor(...targetProfileIds: string[]): UserDataAdoptionManifest {
	return {
		format: USER_DATA_ADOPTION_FORMAT,
		formatVersion: USER_DATA_ADOPTION_FORMAT_VERSION,
		sourceBackup: "/backups/pre-reset.sqlite",
		owners: [
			{
				sourceUserId: "source-user",
				targetUserId: "owner-user",
				profiles: targetProfileIds.map((targetProfileId) => ({ sourceProfileId: `source-${targetProfileId}`, targetProfileId })),
			},
		],
	};
}

function planWith(items: AdoptionItem[]): AdoptionPlan {
	const totals = emptyTotals();
	for (const item of items) totals[item.kind]++;

	return { dryRun: false, totals, items };
}

async function userRatingsRows() {
	return await client().select().from(schema.userRatings);
}

function ratingRow(targetProfileId: string, metadataId: string): PreparedAdoptionRow {
	return { kind: "rating", sourceId: metadataId, targetProfileId, values: { metadataId, rating: 2 } };
}

/** Metadata ids adopted onto one profile's system default list, in stored order. */
async function adoptedDefaultListMetadataIds(profileId: string): Promise<string[]> {
	const listIds = new Set(
		(await selectPlaylists(client())).filter((row) => row.profileId === profileId && row.kind === "watchlist").map((row) => row.id),
	);

	return (await selectPlaylistItems(client())).filter((row) => listIds.has(row.playlistId)).map((row) => row.metadataId);
}

function watchlistRow(targetProfileId: string, metadataId: string): PreparedAdoptionRow {
	return { kind: "watchlist", sourceId: metadataId, targetProfileId, values: { metadataId } };
}

beforeEach(async () => {
	await insertVerifiedUser(client(), "owner-user", "Owner");
	await insertVerifiedUser(client(), "other-user", "Other");
	await insertProfiles(client(), [
		{ id: "target-profile", userId: "owner-user", name: "Target" },
		{ id: "second-target-profile", userId: "owner-user", name: "Second target" },
		{ id: "foreign-profile", userId: "other-user", name: "Foreign" },
	]);
});

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	audits.length = 0;
	invalidations.length = 0;
	planned = undefined;
});

describe("user data adoption preview", () => {
	test("a dry run returns the plan without writing rows or recording an audit", async () => {
		await insertMovieMediaFile(client(), "/media/dry.mkv", "movie-dry");
		const plan = planWith([{ kind: "rating", sourceId: "movie-dry", status: "adopted" }]);
		planned = { plan, rows: [ratingRow("target-profile", "movie-dry")] };

		const result = await adoptUserData({ manifest: manifestFor("target-profile"), dryRun: true, actorUserId: "admin-1" });

		expect(result.plan).toBe(plan);
		expect(result).toMatchObject({ applied: 1, skipped: 0, conflicts: 0 });
		expect(await userRatingsRows()).toEqual([]);
		expect(audits).toEqual([]);
		expect(invalidations).toEqual([]);
	});
});

describe("user data adoption writes", () => {
	test("apply writes only the prepared rows through their owning repositories", async () => {
		const mediaFileId = await insertMovieMediaFile(client(), "/media/apply.mkv", "movie-apply");
		const watchedAt = new Date("2024-03-04T05:06:07Z");
		planned = {
			plan: planWith([{ kind: "rating", sourceId: "movie-apply", status: "adopted" }]),
			rows: [
				ratingRow("target-profile", "movie-apply"),
				watchlistRow("target-profile", "movie-apply"),
				{
					kind: "history",
					sourceId: mediaFileId,
					targetProfileId: "target-profile",
					values: { mediaFileId, durationWatched: 120, isFullWatch: true, isManual: true, watchedAt },
				},
				{
					kind: "progress",
					sourceId: mediaFileId,
					targetProfileId: "target-profile",
					values: { fileId: mediaFileId, position: 30, duration: 100, completed: false, subtitleId: "eng" },
				},
				{
					kind: "stream-prefs",
					sourceId: "movie-apply",
					targetProfileId: "target-profile",
					values: { metadataId: "movie-apply", audioLanguage: "en", subtitleLanguage: "fr" },
				},
				{
					kind: "preference-blob",
					sourceId: "autoplay",
					targetProfileId: "target-profile",
					values: { key: "autoplay", value: "true" },
				},
			],
		};

		const result = await adoptUserData({ manifest: manifestFor("target-profile"), actorUserId: "admin-1" });

		expect(await userRatingsRows()).toEqual([
			expect.objectContaining({ profileId: "target-profile", metadataId: "movie-apply", rating: 2 }),
		]);
		expect(await adoptedDefaultListMetadataIds("target-profile")).toEqual(["movie-apply"]);
		expect(await selectWatchedHistory(client())).toEqual([
			expect.objectContaining({ profileId: "target-profile", mediaFileId, durationWatched: 120, isFullWatch: true, watchedAt }),
		]);
		expect(await selectPlaybackProgress(client())).toEqual([
			expect.objectContaining({
				profileId: "target-profile",
				mediaFileId,
				position: 30,
				duration: 100,
				completed: false,
				subtitleId: "eng",
			}),
		]);
		expect(await selectProfileStreamPrefs(client())).toEqual([
			expect.objectContaining({ profileId: "target-profile", metadataId: "movie-apply", audioLanguage: "en", subtitleLanguage: "fr" }),
		]);
		expect(await selectProfilePreferenceOverrides(client())).toEqual([
			expect.objectContaining({ profileId: "target-profile", key: "autoplay", value: "true" }),
		]);
		expect(result).toMatchObject({ applied: 1, skipped: 0, conflicts: 0 });
	});
});

describe("user data adoption safeguards", () => {
	test("a conflicting source is never written even when a row was prepared for it", async () => {
		await insertMovieMediaFile(client(), "/media/kept.mkv", "movie-kept");
		await insertMovieMediaFile(client(), "/media/conflict.mkv", "movie-conflict");
		planned = {
			plan: planWith([
				{ kind: "watchlist", sourceId: "movie-kept", status: "adopted" },
				{ kind: "watchlist", sourceId: "movie-conflict", status: "conflict", code: ADOPTION_CODES.metadataConflict },
			]),
			rows: [watchlistRow("target-profile", "movie-kept"), watchlistRow("target-profile", "movie-conflict")],
		};

		const result = await adoptUserData({ manifest: manifestFor("target-profile") });

		expect(await adoptedDefaultListMetadataIds("target-profile")).toEqual(["movie-kept"]);
		expect(result).toMatchObject({ applied: 1, conflicts: 1 });
	});

	test("a target profile owned by another user is refused before any write", async () => {
		await insertMovieMediaFile(client(), "/media/foreign.mkv", "movie-foreign");
		planned = {
			plan: planWith([{ kind: "watchlist", sourceId: "movie-foreign", status: "adopted" }]),
			rows: [watchlistRow("foreign-profile", "movie-foreign")],
		};

		let caught: unknown;
		try {
			await adoptUserData({ manifest: manifestFor("target-profile") });
		} catch (error) {
			caught = error;
		}

		expect(caught).toMatchObject({ category: "forbidden", code: "user_adoption.manifest_owner" });
		expect(await adoptedDefaultListMetadataIds("target-profile")).toEqual([]);
		expect(audits).toEqual([]);
	});

	test("a failed write rolls back every row of that profile's transaction", async () => {
		const mediaFileId = await insertMovieMediaFile(client(), "/media/rollback.mkv", "movie-rollback");
		planned = {
			plan: planWith([{ kind: "watchlist", sourceId: "movie-rollback", status: "adopted" }]),
			rows: [
				watchlistRow("target-profile", "movie-rollback"),
				{
					kind: "progress",
					sourceId: mediaFileId,
					targetProfileId: "target-profile",
					values: { fileId: mediaFileId, position: 1, duration: 10, completed: false },
				},
			],
		};
		activeStubs.push(stubMethod(playbackRepository, "upsertAdoptedProgress", () => Promise.reject(new Error("disk full"))));

		let caught: unknown;
		try {
			await adoptUserData({ manifest: manifestFor("target-profile") });
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(Error);
		expect(await adoptedDefaultListMetadataIds("target-profile")).toEqual([]);
		expect(await selectPlaybackProgress(client())).toEqual([]);
		expect(audits).toEqual([]);
		expect(invalidations).toEqual([]);
	});
});

describe("user data adoption audit and invalidation", () => {
	test("a successful profile invalidates its caches once and the run audits the counts", async () => {
		await insertMovieMediaFile(client(), "/media/first.mkv", "movie-first");
		await insertMovieMediaFile(client(), "/media/second.mkv", "movie-second");
		const manifest = manifestFor("target-profile", "second-target-profile");
		planned = {
			plan: planWith([
				{ kind: "watchlist", sourceId: "movie-first", status: "adopted" },
				{ kind: "watchlist", sourceId: "movie-second", status: "skipped" },
			]),
			rows: [watchlistRow("target-profile", "movie-first"), watchlistRow("second-target-profile", "movie-second")],
		};

		await adoptUserData({ manifest, actorUserId: "admin-1" });

		expect(invalidations).toEqual([
			{ profileId: "target-profile", scope: "full" },
			{ profileId: "second-target-profile", scope: "full" },
		]);
		expect(audits).toEqual([
			expect.objectContaining({
				action: "create",
				resourceType: "user_data_adoption",
				context: { actorUserId: "admin-1" },
				after: expect.objectContaining({
					code: "user_adoption.applied",
					sourceBackup: "/backups/pre-reset.sqlite",
					actorUserId: "admin-1",
					applied: 1,
					skipped: 1,
					conflicts: 0,
				}),
			}),
		]);
	});
});
