import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { clearNamedCaches } from "@/utils/cache/memory-cache/cache-registry.registry";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertProfiles,
	insertSeasons,
	insertUsers,
} from "../../../tests/helpers/rows.fixture";
import { getApi16DetailsView, readLegacyDetailsView, toApi16DetailsView } from "./api-1-6-details.reader";

/** Statement counts need the timing proxy enabled at construction time. */
function useCountedTestDatabase() {
	let factory: DatabaseFactory | undefined;
	let tempDir = "";
	let spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-details-view-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"), { queryStats: true });
		factory.migrate();
		// The caches below are process-wide and outlive this database: a statement count is only
		// comparable when every test starts cold, whatever file or test ran before it.
		profilePoliciesRepository.invalidate();
		profilePreferencesRepository.invalidateAll();
		profilesRepository.invalidateAllCached();
		clearNamedCaches();
		spies = [
			spyOn(databaseFactory, "getClient").mockImplementation((options) => factory!.getClient(options)),
			spyOn(databaseFactory, "transaction").mockImplementation((callback, options) => factory!.transaction(callback, options)),
		];
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory = undefined;
		removeTreeSync(tempDir);
	});

	return {
		client: () => factory!.getClient(),
		statements: () => factory!.getQueryStats().queryCount,
		reset: () => factory!.resetQueryStats(),
	};
}

const db = useCountedTestDatabase();
const actionContext = toResourceActionContext({ role: "user" }, { id: "profile-1" }, serverCapabilitiesService.get());
const ALL_SECTIONS = ["similar", "collection", "mediaFiles", "seasons", "smartPlay", "userState"] as const;

beforeEach(async () => {
	const client = db.client();
	await insertLibraries(client, { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertUsers(client, { id: "user-1", name: "Ann", email: "ann@example.test", emailVerified: true });
	await insertProfiles(client, { id: "profile-1", userId: "user-1", name: "Ann" });
	await insertMetadata(client, { id: "meta-series", stableKey: "series:1", title: "Series", type: "tv_show", releaseDate: "2026-01-01" });
	await insertSeasons(client, [{ id: "season-1", metadataId: "meta-series", stableKey: "season:1", seasonNumber: 1 }]);
	await insertEpisodes(client, [
		{ id: "ep-1", seasonId: "season-1", stableKey: "episode:1", episodeNumber: 1 },
		{ id: "ep-2", seasonId: "season-1", stableKey: "episode:2", episodeNumber: 2 },
	]);
	await insertMediaFiles(client, [
		{ id: "mf-1", metadataId: "meta-series", episodeId: "ep-1", libraryId: "lib-tv", fileName: "e1.mkv", filePath: "/tv/e1.mkv" },
		{ id: "mf-2", metadataId: "meta-series", episodeId: "ep-2", libraryId: "lib-tv", fileName: "e2.mkv", filePath: "/tv/e2.mkv" },
	]);
});

test("the default details view keeps the historical key order and statement count", async () => {
	db.reset();
	const baseline = await readLegacyDetailsView("meta-series", "profile-1", actionContext);
	const baselineStatements = db.statements();
	db.reset();
	const explicit = await readLegacyDetailsView("meta-series", "profile-1", actionContext, { include: [...ALL_SECTIONS] });

	expect(Object.keys(baseline)).toEqual(["metadata", "mediaFiles", "seasons", "userState", "smartPlay", "specialsCount", "actions"]);
	expect(baseline.seasons.flatMap((season) => season.episodes.map((episode) => episode.id))).toEqual(["ep-1", "ep-2"]);
	expect(baseline.specialsCount).toBe(0);
	expect(baseline.actions).toEqual(explicit.actions);
	// Logger-counted statements, cold caches: the merged detail row, the profile
	// read, the smart-play preferences, the details bundle, the default-list
	// membership and the rating. The explicit call reuses the profile/preferences
	// caches the baseline warmed, and its opt-in similar read adds the crew-role
	// title scan plus the fallback ranking (the crew-credit scan streams through
	// a raw cursor the logger does not count; the fixture's title has no
	// collection, so the collection read adds none). Both calls therefore count six.
	expect(baselineStatements).toBe(6);
	expect(db.statements()).toBe(6);
});

test("fields project only metadata, leaving the other sections full", async () => {
	const view = await readLegacyDetailsView("meta-series", "profile-1", undefined, { fields: "id,title" });

	expect(Object.keys(view.metadata)).toEqual(["id", "title"]);
	expect(view.metadata.id).toBe("meta-series");
	expect(view.metadata.title).toBe("Series");
	expect(Object.keys(view.userState)).toEqual(["inDefaultList", "rating", "isWatched", "progress"]);
	expect(view.mediaFiles[0]?.fileName).toBe("e1.mkv");
});

test("a similar-only TV view omits seasons and media files but keeps playable actions", async () => {
	db.reset();
	const full = await readLegacyDetailsView("meta-series", "profile-1", actionContext);
	const fullStatements = db.statements();

	db.reset();
	const view = await readLegacyDetailsView("meta-series", "profile-1", actionContext, { include: ["similar"] });

	expect(Object.keys(view)).toEqual(["metadata", "specialsCount", "similar", "actions"]);
	expect(view.specialsCount).toBe(full.specialsCount);
	expect((view as unknown as { similar: unknown[] }).similar).toEqual([]);
	expect(view.actions?.play?.allowed).toBe(true);
	expect(db.statements()).toBeLessThan(fullStatements);
});

test("ships the full season, episode and media rows of the bundled read", async () => {
	const view = await readLegacyDetailsView("meta-series", "profile-1");

	expect(view.seasons[0]).toMatchObject({
		id: "season-1",
		stableKey: "season:1",
		metadataId: "meta-series",
		imageId: null,
		seasonNumber: 1,
		name: null,
		overview: null,
		airDate: null,
		status: null,
	});
	const episode = view.seasons[0]?.episodes[0];
	expect(episode).toMatchObject({
		id: "ep-1",
		stableKey: "episode:1",
		seasonId: "season-1",
		imageId: null,
		episodeType: "regular",
		episodeNumber: 1,
		absoluteNumber: null,
		title: null,
		overview: null,
		airDate: null,
	});
	expect(episode?.mediaFiles[0]).toMatchObject({
		id: "mf-1",
		libraryId: "lib-tv",
		metadataId: "meta-series",
		movieId: null,
		episodeId: "ep-1",
		filePath: "/tv/e1.mkv",
		fileName: "e1.mkv",
		formatName: null,
		duration: null,
		isDefault: false,
		isEnabled: true,
	});
	expect(view.userState.progress).toMatchObject({
		status: "unwatched",
		completedEpisodes: 0,
		totalEpisodes: 2,
		episodes: { "ep-1": { status: "unwatched", progress: null }, "ep-2": { status: "unwatched", progress: null } },
		fileProgress: {},
	});
	expect(view.userState.isWatched).toBe(false);
	expect(view.smartPlay).toMatchObject({ mediaFileId: "mf-1", seasonNumber: 1, episodeNumber: 1, seriesTitle: "Series" });
	expect(view.smartPlay).not.toHaveProperty("resumePositionSeconds");
	expect(view.userState.progress).not.toHaveProperty("resumePositionSeconds");
	expect(view.userState.progress?.episodes["ep-1"]).not.toHaveProperty("resumePositionSeconds");
	expect(episode).not.toHaveProperty("preferredMediaFileId");
});

test("the 1.6 wire mapping strips the 1.7 preferred file from nested season episodes", async () => {
	const view = await readLegacyDetailsView("meta-series", "profile-1");
	const episode = view.seasons[0]?.episodes[0];
	if (episode === undefined) throw new Error("Expected the first bundled episode");
	Object.assign(episode, { preferredMediaFileId: "mf-1" });

	const wire = toApi16DetailsView(view);

	expect(wire.seasons?.[0]?.episodes[0]?.id).toBe("ep-1");
	expect(wire.seasons?.[0]?.episodes[0]).not.toHaveProperty("preferredMediaFileId");
});

test("two projections in sequence do not strip fields from the shared metadata row", async () => {
	await readLegacyDetailsView("meta-series", "profile-1", undefined, { fields: "id" });

	const view = await readLegacyDetailsView("meta-series", "profile-1", undefined, { fields: "id,title" });

	expect(Object.keys(view.metadata)).toEqual(["id", "title"]);
	expect(view.metadata.title).toBe("Series");
});

test("the 1.6 wire details view maps the default-list flag and refused action reasons", async () => {
	const view = await getApi16DetailsView("meta-series", "profile-1", actionContext);

	expect(view.userState).toEqual({
		rating: null,
		isWatched: false,
		progress: {
			status: "unwatched",
			progress: null,
			fileProgress: {},
			completedEpisodes: 0,
			totalEpisodes: 2,
			episodes: {
				"ep-1": { status: "unwatched", progress: null },
				"ep-2": { status: "unwatched", progress: null },
			},
		},
		inWatchlist: false,
	});
	expect(view.actions?.play).toEqual({ allowed: true });
	expect(view.actions?.download).toEqual({ allowed: true });
	expect(view.actions?.edit).toEqual({ allowed: false, reason: "permission.denied" });
	expect(view.seasons?.[0]?.episodes[0]).not.toHaveProperty("preferredMediaFileId");
	expect(view.seasons?.[0]?.episodes[0]).not.toHaveProperty("resumePositionSeconds");
	expect(view.smartPlay).not.toHaveProperty("resumePositionSeconds");
});
