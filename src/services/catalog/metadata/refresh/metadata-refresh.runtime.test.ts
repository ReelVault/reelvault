import { afterEach, expect, test } from "bun:test";

import { rejectPluginHook } from "@reelvault/sdk/plugin";

import { providerService } from "@/plugins/capabilities/provider.service";
import { PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";

import { insertSeriesEpisode } from "../../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { selectEpisodes } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRefreshService, updateRefreshedMetadata } from "./metadata-refresh.runtime";

const db = useTestDatabase();
const stubs: MethodStub[] = [];
const hookUnsubscribes: Array<() => void> = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const unsubscribe of hookUnsubscribes.splice(0).toReversed()) unsubscribe();
});

function storedTitle(metadataId: string): string {
	return (db.sqlite().query("SELECT title FROM metadata WHERE id = ?").get(metadataId) as { title: string }).title;
}

function stubSeasonSync(): void {
	stubs.push(
		stubMethod(providerService, "fetchSeasonFromLinks", (_links: unknown, seasonNumber: number) =>
			Promise.resolve([{ provider: "tmdb", metadata: { seasonNumber, episodes: [{ episodeNumber: 1, name: "Pilot" }] } }]),
		),
	);
}

function storedOverview(metadataId: string): string | null {
	return (db.sqlite().query("SELECT overview FROM metadata WHERE id = ?").get(metadataId) as { overview: string | null }).overview;
}

function setStoredOverview(metadataId: string, overview: string): void {
	db.sqlite().prepare("UPDATE metadata SET overview = ? WHERE id = ?").run(overview, metadataId);
}

test("a title refresh fetches its seasons in the library's language, so Polish episode titles stay Polish", async () => {
	const { metadataId, episodeId } = await insertSeriesEpisode(db.client(), "pl");
	stubs.push(
		stubMethod(providerService, "fetchDetailsByProvider", (_providerId: string, _type: string, externalId: string) =>
			Promise.resolve({ externalId, title: "Serial", releaseDate: "2020-01-01", seasons: [{ seasonNumber: 1, name: "Sezon 1" }] }),
		),
		stubMethod(providerService, "fetchSeasonFromLinks", (_links: unknown, seasonNumber: number, language?: string) =>
			Promise.resolve([
				{
					provider: "tmdb",
					metadata: {
						seasonNumber,
						episodes: [{ episodeNumber: 1, name: language === "pl" ? "Pilot (polski)" : "Pilot (English)" }],
					},
				},
			]),
		),
	);

	await metadataRefreshService.refresh(metadataId, {});

	expect((await selectEpisodes(db.client())).find((row) => row.id === episodeId)).toMatchObject({ title: "Pilot (polski)" });
});

test("keeps an admin overview edit made while providers were fetched when provider values match the stored row", async () => {
	const { metadataId } = await insertSeriesEpisode(db.client(), null);
	setStoredOverview(metadataId, "Stored overview");
	stubs.push(
		stubMethod(providerService, "fetchDetailsByProvider", (_providerId: string, _type: string, externalId: string) => {
			setStoredOverview(metadataId, "Admin overview");

			return Promise.resolve({
				externalId,
				title: "Show",
				releaseDate: "2020-01-01",
				overview: "Stored overview",
				popularity: 0,
				seasons: [{ seasonNumber: 1, name: "Season 1" }],
			});
		}),
		stubMethod(providerService, "fetchSeasonFromLinks", (_links: unknown, seasonNumber: number, _language?: string) =>
			Promise.resolve([{ provider: "tmdb", metadata: { seasonNumber, episodes: [{ episodeNumber: 1, name: "Pilot" }] } }]),
		),
	);

	await metadataRefreshService.refresh(metadataId, {});

	expect(storedOverview(metadataId)).toBe("Admin overview");
});

test("stores a changed overview and reports true through the runtime wrapper", async () => {
	const { metadataId } = await insertSeriesEpisode(db.client(), null);

	const written = await updateRefreshedMetadata(
		metadataId,
		{ title: "Show", releaseDate: "2020-01-01", overview: "Stored overview" },
		{ title: "Show", overview: null, releaseDate: "2020-01-01", popularity: 0, hasMissingTranslation: false },
	);

	expect(written).toBe(true);
	expect(storedOverview(metadataId)).toBe("Stored overview");
});

test("reports false and leaves the stored overview when provider values match the snapshot through the runtime wrapper", async () => {
	const { metadataId } = await insertSeriesEpisode(db.client(), null);
	setStoredOverview(metadataId, "Stored overview");
	setStoredOverview(metadataId, "Admin overview");

	const written = await updateRefreshedMetadata(
		metadataId,
		{ title: "Show", releaseDate: "2020-01-01", overview: "Stored overview" },
		{ title: "Show", overview: "Stored overview", releaseDate: "2020-01-01", popularity: 0, hasMissingTranslation: false },
	);

	expect(written).toBe(false);
	expect(storedOverview(metadataId)).toBe("Admin overview");
});

test("refuses a refresh with a whitespace provider title when no metadata save handler is registered", async () => {
	const { metadataId } = await insertSeriesEpisode(db.client(), null);
	stubs.push(
		stubMethod(providerService, "fetchDetailsByProvider", (_providerId: string, _type: string, externalId: string) =>
			Promise.resolve({ externalId, title: "   ", releaseDate: "2020-01-01", seasons: [{ seasonNumber: 1, name: "Season 1" }] }),
		),
	);
	stubSeasonSync();

	await expect(metadataRefreshService.refresh(metadataId, {})).rejects.toMatchObject({
		category: "validation",
		code: "metadata.invalid_candidate",
	});
	expect(storedTitle(metadataId)).toBe("Show");
});

test("stores the handler replacement title on refresh when a metadata save handler is registered", async () => {
	const { metadataId } = await insertSeriesEpisode(db.client(), null);
	hookUnsubscribes.push(
		pluginHookBus.register("org.example.runtime-normalizer", PLUGIN_HOOK_NAMES.metadataSave, ({ candidate }) => ({
			...candidate,
			title: "Hook title",
		})),
	);
	stubs.push(
		stubMethod(providerService, "fetchDetailsByProvider", (_providerId: string, _type: string, externalId: string) =>
			Promise.resolve({ externalId, title: "Provider title", releaseDate: "2020-01-01", seasons: [{ seasonNumber: 1, name: "Season 1" }] }),
		),
	);
	stubSeasonSync();

	await metadataRefreshService.refresh(metadataId, {});

	expect(storedTitle(metadataId)).toBe("Hook title");
});

test("refuses a refresh the metadata save handler rejects", async () => {
	const { metadataId } = await insertSeriesEpisode(db.client(), null);
	hookUnsubscribes.push(
		pluginHookBus.register("org.example.runtime-normalizer", PLUGIN_HOOK_NAMES.metadataSave, () => rejectPluginHook("blocked by policy")),
	);
	stubs.push(
		stubMethod(providerService, "fetchDetailsByProvider", (_providerId: string, _type: string, externalId: string) =>
			Promise.resolve({ externalId, title: "Provider title", releaseDate: "2020-01-01", seasons: [{ seasonNumber: 1, name: "Season 1" }] }),
		),
	);
	stubSeasonSync();

	await expect(metadataRefreshService.refresh(metadataId, {})).rejects.toMatchObject({
		category: "forbidden",
		code: "plugin.hook_rejected",
		params: { hook: "beforeMetadataSave", plugin: "org.example.runtime-normalizer" },
	});
	expect(storedTitle(metadataId)).toBe("Show");
});
