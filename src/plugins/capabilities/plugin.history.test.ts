import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { PLUGIN_HISTORY_MAX_LIMIT } from "@reelvault/sdk/common/plugin-runtime-limits";
import type { PluginHttpRoute, PluginManifest, PluginRuntime, ReelVaultPlugin } from "@reelvault/sdk/plugin";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { type PluginRequestContext, runWithPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { pluginRoutesRegistry } from "@/plugins/runtime/plugin.routes";
import { pluginRouteDispatchService } from "@/services/plugins/plugin-route-dispatch.service";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import {
	insertGenres,
	insertProfiles,
	insertUsers,
	insertWatchedHistory,
	updateMediaFileDuration,
} from "../../../tests/helpers/rows.fixture";
import { countStatements } from "../../../tests/helpers/statement-count.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { pluginHistoryService } from "./plugin.history";

const db = useTestDatabase();
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T/;

const WATCHES = [
	{ id: "play-old", metadataId: "meta-a", daysAgo: 10, position: 120, completed: false },
	{ id: "play-mid", metadataId: "meta-b", daysAgo: 5, position: 240, completed: true },
	{ id: "play-new", metadataId: "meta-a", daysAgo: 1, position: 360, completed: true },
];

const HISTORY_PLUGIN_ID = "org.reelvault.history";

const HISTORY_CONTEXT: PluginRequestContext = {
	pluginId: HISTORY_PLUGIN_ID,
	user: { id: "user-1", role: "user" },
	profileId: "profile-1",
	isPublic: false,
};

function withRequestContext<T>(run: () => T, overrides: Partial<PluginRequestContext> = {}): T {
	return runWithPluginRequestContext({ ...HISTORY_CONTEXT, ...overrides }, run);
}

const ROUTE_PLUGIN_ID = "org.reelvault.history-route";
const manifest: PluginManifest = {
	id: ROUTE_PLUGIN_ID,
	name: "History route",
	version: "1.0.0",
	entry: "./dist/index.js",
	capabilities: ["historyRead"],
};
const plugin: ReelVaultPlugin = { setup: async () => undefined };

function registerHistoryRoute(handler: PluginHttpRoute["handler"], access: "public" | "user" = "user"): void {
	const runtime: PluginRuntime = {
		manifest,
		plugin,
		state: "discovered",
		providerIds: [],
		subtitleProviderIds: [],
		analyzerIds: [],
		jobNames: [],
	};
	pluginRegistry.register(runtime, []);
	pluginRegistry.enable(ROUTE_PLUGIN_ID);
	pluginRoutesRegistry.register(ROUTE_PLUGIN_ID, [{ method: "GET", path: "/history", access, handler }]);
}

beforeEach(async () => {
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Ann", email: "ann@example.test", emailVerified: true },
		{ id: "user-2", name: "Bob", email: "bob@example.test", emailVerified: true },
	]);
	await insertProfiles(db.client(), [
		{ id: "profile-1", userId: "user-1", name: "Main" },
		{ id: "profile-2", userId: "user-2", name: "Other" },
	]);
});

afterEach(() => {
	pluginRegistry.clear();
	pluginRoutesRegistry.unregisterPlugin(ROUTE_PLUGIN_ID);
});

/** One 600-second movie file per title, so entry duration is a known literal. */
async function seedTitle(metadataId: string): Promise<string> {
	const fileId = await insertMovieMediaFile(db.client(), `/media/${metadataId}.mkv`, metadataId);
	await updateMediaFileDuration(db.client(), fileId, 600);

	return fileId;
}

async function seedWatches(): Promise<void> {
	const files = new Map<string, string>();
	for (const watch of WATCHES) {
		if (!files.has(watch.metadataId)) files.set(watch.metadataId, await seedTitle(watch.metadataId));
	}

	const now = Date.now();
	for (const watch of WATCHES) {
		const mediaFileId = files.get(watch.metadataId);
		if (!mediaFileId) throw new Error("Expected a seeded media file");
		await insertWatchedHistory(db.client(), {
			id: watch.id,
			mediaFileId,
			profileId: "profile-1",
			durationWatched: watch.position,
			isFullWatch: watch.completed,
			watchedAt: new Date(now - watch.daysAgo * 86_400_000),
			createdAt: new Date(),
			updatedAt: new Date(),
		});
	}
}

describe("pluginHistoryService.read", () => {
	test("returns newest-first, paged entries for one profile only", async () => {
		await seedWatches();
		const otherFileId = await seedTitle("meta-other");
		await insertWatchedHistory(db.client(), {
			id: "play-other-profile",
			mediaFileId: otherFileId,
			profileId: "profile-2",
			durationWatched: 999,
			isFullWatch: false,
			watchedAt: new Date(),
			createdAt: new Date(),
			updatedAt: new Date(),
		});

		const firstPage = await withRequestContext(() => pluginHistoryService.read(HISTORY_PLUGIN_ID, { profileId: "profile-1", limit: 2 }));
		const secondPage = await withRequestContext(() =>
			pluginHistoryService.read(HISTORY_PLUGIN_ID, { profileId: "profile-1", limit: 2, offset: 1 }),
		);

		expect(firstPage.map((entry) => entry.metadataId)).toEqual(["meta-a", "meta-b"]);
		expect(firstPage[0]).toMatchObject({
			metadataId: "meta-a",
			profileId: "profile-1",
			position: 360,
			duration: 600,
			completed: true,
		});
		expect(firstPage[0]?.watchedAt).toMatch(ISO_TIMESTAMP);
		expect(secondPage.map((entry) => entry.metadataId)).toEqual(["meta-b", "meta-a"]);
		expect(secondPage.map((entry) => entry.position)).toEqual([240, 120]);
	});

	test("applies an inclusive ISO lower bound to watchedAt", async () => {
		await seedWatches();
		const since = new Date(Date.now() - 6 * 86_400_000).toISOString();

		const entries = await withRequestContext(() => pluginHistoryService.read(HISTORY_PLUGIN_ID, { profileId: "profile-1", since }));

		expect(entries.map((entry) => entry.metadataId)).toEqual(["meta-a", "meta-b"]);
	});

	test("refuses a background call with no request context", async () => {
		await expect(pluginHistoryService.read(HISTORY_PLUGIN_ID)).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.history_context_required",
		});
	});

	test("refuses a request context without an authenticated caller", async () => {
		await expect(
			withRequestContext(() => pluginHistoryService.read(HISTORY_PLUGIN_ID, {}), {
				user: { id: "", role: "public" },
				profileId: undefined,
				isPublic: true,
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "plugin.history_context_required" });
	});

	test("refuses a different profile id", async () => {
		await seedWatches();

		await expect(withRequestContext(() => pluginHistoryService.read(HISTORY_PLUGIN_ID, { profileId: "profile-2" }))).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.history_profile_forbidden",
		});
	});

	test("uses the request profile when the plugin omits it", async () => {
		await seedWatches();

		const entries = await withRequestContext(() => pluginHistoryService.read(HISTORY_PLUGIN_ID, {}));

		expect(entries.map((entry) => entry.profileId)).toEqual(["profile-1", "profile-1", "profile-1"]);
	});

	test("rejects an invalid since timestamp", async () => {
		await expect(
			withRequestContext(() => pluginHistoryService.read(HISTORY_PLUGIN_ID, { profileId: "profile-1", since: "not-a-date" })),
		).rejects.toMatchObject({ category: "validation", code: "plugin.history.invalid_since" });
	});

	test("a plugin route reads its own profile history", async () => {
		await seedWatches();
		registerHistoryRoute(async () => ({ body: (await pluginHistoryService.read(ROUTE_PLUGIN_ID, {})).map((entry) => entry.metadataId) }));

		const result = await pluginRouteDispatchService.dispatch({
			pluginId: ROUTE_PLUGIN_ID,
			method: "GET",
			path: "/history",
			query: {},
			body: undefined,
			user: { id: "user-1", role: "user", profileId: "profile-1" },
		});

		expect(result).toMatchObject({ type: "success", status: 200, body: ["meta-a", "meta-b", "meta-a"] });
	});

	test("a public route refuses history even with a profile on the request", async () => {
		await seedWatches();
		registerHistoryRoute(async () => ({ body: await pluginHistoryService.read(ROUTE_PLUGIN_ID, {}) }), "public");

		await expect(
			pluginRouteDispatchService.dispatch({
				pluginId: ROUTE_PLUGIN_ID,
				method: "GET",
				path: "/history",
				query: {},
				body: undefined,
				user: { id: "", role: "user", profileId: "profile-1" },
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "plugin.history_context_required" });
	});
});

describe("pluginHistoryService.read paging defaults", () => {
	test("returns the request profile's entries when read is called without options", async () => {
		await seedWatches();

		const entries = await withRequestContext(() => pluginHistoryService.read(HISTORY_PLUGIN_ID));

		expect(entries.map((entry) => entry.metadataId)).toEqual(["meta-a", "meta-b", "meta-a"]);
	});

	test("treats a NaN limit as the default page instead of returning every entry", async () => {
		const fileId = await seedTitle("meta-many");
		const now = Date.now();
		for (let index = 0; index < 105; index++) {
			await insertWatchedHistory(db.client(), {
				id: `play-many-${index}`,
				mediaFileId: fileId,
				profileId: "profile-1",
				durationWatched: 60,
				isFullWatch: false,
				watchedAt: new Date(now - index * 60_000),
				createdAt: new Date(),
				updatedAt: new Date(),
			});
		}

		const entries = await withRequestContext(() => pluginHistoryService.read(HISTORY_PLUGIN_ID, { limit: Number.NaN }));

		expect(entries).toHaveLength(100);
	});

	test("caps a read page at the maximum even when more entries are requested", async () => {
		const fileId = await seedTitle("meta-cap");
		const now = Date.now();
		const total = PLUGIN_HISTORY_MAX_LIMIT + 100;
		for (let start = 0; start < total; start += 500) {
			const count = Math.min(500, total - start);
			await db
				.client()
				.insert(schema.watchedHistory)
				.values(
					Array.from({ length: count }, (_, index) => ({
						id: `play-cap-${start + index}`,
						mediaFileId: fileId,
						profileId: "profile-1",
						durationWatched: 60,
						isFullWatch: false,
						watchedAt: new Date(now - (start + index) * 60_000),
						createdAt: new Date(),
						updatedAt: new Date(),
					})),
				);
		}

		const entries = await withRequestContext(() =>
			pluginHistoryService.read(HISTORY_PLUGIN_ID, { limit: PLUGIN_HISTORY_MAX_LIMIT + 1000 }),
		);

		expect(entries).toHaveLength(5000);
	});
});

describe("pluginHistoryService.stats", () => {
	test("totals watch time and completions and ranks titles and genres", async () => {
		await seedWatches();
		await insertGenres(db.client(), { id: "genre-action", stableKey: "genre-action", name: "Action" });
		await insertGenres(db.client(), { id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
		await db
			.client()
			.insert(schema.metadataGenres)
			.values([
				{ metadataId: "meta-a", genreId: "genre-action" },
				{ metadataId: "meta-b", genreId: "genre-drama" },
			]);

		const stats = await withRequestContext(() => pluginHistoryService.stats(HISTORY_PLUGIN_ID, { profileId: "profile-1" }));

		expect(stats.totalWatchTime).toBe(720);
		expect(stats.completedCount).toBe(2);
		expect(stats.topMetadataIds).toEqual([
			{ metadataId: "meta-a", count: 2 },
			{ metadataId: "meta-b", count: 1 },
		]);
		expect(stats.topGenres).toEqual([
			{ genre: "Action", count: 2 },
			{ genre: "Drama", count: 1 },
		]);
	});

	test("summarises the profile's history in one statement", async () => {
		await seedWatches();

		const { statements } = await countStatements(db.sqlite(), () =>
			withRequestContext(() => pluginHistoryService.stats(HISTORY_PLUGIN_ID)),
		);

		expect(statements).toHaveLength(1);
	});

	test("ranks tied titles by id and tied genres by name", async () => {
		const fileA = await seedTitle("meta-a");
		const fileB = await seedTitle("meta-b");
		const now = new Date();
		for (const [id, mediaFileId] of [
			["play-a", fileA],
			["play-b", fileB],
		] as const) {
			await insertWatchedHistory(db.client(), {
				id,
				mediaFileId,
				profileId: "profile-1",
				durationWatched: 60,
				isFullWatch: false,
				watchedAt: now,
				createdAt: now,
				updatedAt: now,
			});
		}
		await insertGenres(db.client(), [
			{ id: "genre-z", stableKey: "genre-z", name: "Zeta" },
			{ id: "genre-a", stableKey: "genre-a", name: "Alpha" },
		]);
		await db
			.client()
			.insert(schema.metadataGenres)
			.values([
				{ metadataId: "meta-a", genreId: "genre-z" },
				{ metadataId: "meta-b", genreId: "genre-a" },
			]);

		const stats = await withRequestContext(() => pluginHistoryService.stats(HISTORY_PLUGIN_ID));

		expect(stats.topMetadataIds).toEqual([
			{ metadataId: "meta-a", count: 1 },
			{ metadataId: "meta-b", count: 1 },
		]);
		expect(stats.topGenres).toEqual([
			{ genre: "Alpha", count: 1 },
			{ genre: "Zeta", count: 1 },
		]);
	});

	test("reports zeros for a profile with no history", async () => {
		const stats = await withRequestContext(() => pluginHistoryService.stats(HISTORY_PLUGIN_ID, { profileId: "profile-2" }), {
			profileId: "profile-2",
			user: { id: "user-2", role: "user" },
		});

		expect(stats.totalWatchTime).toBe(0);
		expect(stats.completedCount).toBe(0);
		expect(stats.topMetadataIds).toEqual([]);
		expect(stats.topGenres).toEqual([]);
	});

	test("refuses a different profile id for stats", async () => {
		await expect(withRequestContext(() => pluginHistoryService.stats(HISTORY_PLUGIN_ID, { profileId: "profile-2" }))).rejects.toMatchObject(
			{
				category: "forbidden",
				code: "plugin.history_profile_forbidden",
			},
		);
	});

	test("uses the request profile for stats when the plugin omits it", async () => {
		await seedWatches();

		const stats = await withRequestContext(() => pluginHistoryService.stats(HISTORY_PLUGIN_ID));

		expect(stats.totalWatchTime).toBe(720);
	});

	test("refuses a stats call with no request context", async () => {
		await expect(pluginHistoryService.stats(HISTORY_PLUGIN_ID)).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.history_context_required",
		});
	});
});

describe("pluginHistoryService.stats top-list caps", () => {
	test("caps each top list at the host limit, keeping the tie order at the boundary", async () => {
		const files: string[] = [];
		for (let index = 0; index < 6; index++) files.push(await seedTitle(`meta-${index}`));
		await insertGenres(
			db.client(),
			Array.from({ length: 6 }, (_, index) => ({ id: `genre-${index}`, stableKey: `genre-${index}`, name: `G${index}` })),
		);
		await db
			.client()
			.insert(schema.metadataGenres)
			.values(Array.from({ length: 6 }, (_, index) => ({ metadataId: `meta-${index}`, genreId: `genre-${index}` })));
		const now = new Date();
		for (const [index, mediaFileId] of files.entries()) {
			await insertWatchedHistory(db.client(), {
				id: `play-${index}`,
				mediaFileId,
				profileId: "profile-1",
				durationWatched: 60,
				isFullWatch: false,
				watchedAt: now,
				createdAt: now,
				updatedAt: now,
			});
		}

		const stats = await withRequestContext(() => pluginHistoryService.stats(HISTORY_PLUGIN_ID));

		expect(stats.topMetadataIds).toEqual(Array.from({ length: 5 }, (_, index) => ({ metadataId: `meta-${index}`, count: 1 })));
		expect(stats.topGenres).toEqual(Array.from({ length: 5 }, (_, index) => ({ genre: `G${index}`, count: 1 })));
	});
});

describe("pluginHistoryService plugin binding", () => {
	test("refuses history when the request context belongs to another plugin", async () => {
		await seedWatches();

		await expect(withRequestContext(() => pluginHistoryService.read("org.reelvault.other-plugin", {}))).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.history_context_required",
		});
		await expect(withRequestContext(() => pluginHistoryService.stats("org.reelvault.other-plugin"))).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.history_context_required",
		});
	});
});
