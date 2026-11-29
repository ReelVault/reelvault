import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { toResourceActionContext } from "@/services/auth/resource-actions.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { removeTreeSync } from "@/utils/directory.utils";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertProfiles,
	insertSeasons,
	insertUsers,
} from "../../../../../tests/helpers/rows.fixture";
import { getDetailsView } from "./details.reader";

/** Statement counts need the timing proxy enabled at construction time. */
function useCountedTestDatabase() {
	let factory: DatabaseFactory | undefined;
	let tempDir = "";
	let spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-details-view-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"), { queryStats: true });
		factory.migrate();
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
	const baseline = await getDetailsView("meta-series", "profile-1", actionContext);
	const baselineStatements = db.statements();
	db.reset();
	const explicit = await getDetailsView("meta-series", "profile-1", actionContext, { include: [...ALL_SECTIONS] });

	expect(Object.keys(baseline)).toEqual(["metadata", "mediaFiles", "seasons", "userState", "smartPlay", "specialsCount", "actions"]);
	expect(baseline.seasons.flatMap((season) => season.episodes.map((episode) => episode.id))).toEqual(["ep-1", "ep-2"]);
	expect(baseline.specialsCount).toBe(0);
	expect(baseline.actions).toEqual(explicit.actions);
	// The default path runs the historical aggregate; the opt-in related reads
	// (similar/collection) are the only statements an explicit request adds.
	expect(baselineStatements).toBeLessThanOrEqual(10);
	expect(db.statements()).toBeGreaterThan(baselineStatements);
});

test("fields project only metadata, leaving the other sections full", async () => {
	const view = await getDetailsView("meta-series", "profile-1", undefined, { fields: "id,title" });

	expect(Object.keys(view.metadata)).toEqual(["id", "title"]);
	expect(view.metadata.id).toBe("meta-series");
	expect(view.metadata.title).toBe("Series");
	expect(Object.keys(view.userState)).toEqual(["inWatchlist", "rating", "isWatched", "progress"]);
	expect(view.mediaFiles[0]?.fileName).toBe("e1.mkv");
});

test("a similar-only TV view omits seasons and media files but keeps playable actions", async () => {
	db.reset();
	const full = await getDetailsView("meta-series", "profile-1", actionContext);
	const fullStatements = db.statements();

	db.reset();
	const view = await getDetailsView("meta-series", "profile-1", actionContext, { include: ["similar"] });

	expect(Object.keys(view)).toEqual(["metadata", "specialsCount", "similar", "actions"]);
	expect(view.specialsCount).toBe(full.specialsCount);
	expect((view as unknown as { similar: unknown[] }).similar).toEqual([]);
	expect(view.actions?.play?.allowed).toBe(true);
	expect(db.statements()).toBeLessThan(fullStatements);
});

test("two projections in sequence do not strip fields from the shared metadata row", async () => {
	await getDetailsView("meta-series", "profile-1", undefined, { fields: "id" });

	const view = await getDetailsView("meta-series", "profile-1", undefined, { fields: "id,title" });

	expect(Object.keys(view.metadata)).toEqual(["id", "title"]);
	expect(view.metadata.title).toBe("Series");
});
