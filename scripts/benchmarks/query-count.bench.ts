/**
 * Statement-count audit.
 *
 * Measures how many SQL statements each hot operation executes on an isolated,
 * migrated and seeded database. The point is not timing (the query logger
 * instruments statements with a Proxy, which distorts micro-timings) but the
 * query count: SQLite is synchronous on one connection, so statement count is
 * the latency currency. Each case carries the target the optimization work must
 * reach; `--strict` fails the run while any target is exceeded.
 *
 * Usage:
 *   bun run scripts/benchmark.script.ts query-count [--rows 5000]
 *
 * Add new cases here when an optimization lands; extend the shared seeder
 * (lib/seed.ts) instead of inlining seed SQL.
 */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { metric, printTable, suiteArgs, task } from "benchkit";

import type { SidecarArtworkWriter } from "@/modules/metadata-sidecars/saver/sidecar-artwork.exporter";
import type { SidecarMetadataWriter } from "@/modules/metadata-sidecars/sidecar.types";
import type { SubtitlePreExtractionDependencies } from "@/modules/subtitles/extract/subtitle-preextraction.service";
import type { MetadataProcessState } from "@/services/catalog/metadata/process/metadata-process.types";
import type { CreatedProviderMetadata } from "@/services/catalog/metadata/providers/metadata-create.utils";

import { seedCatalog } from "./lib/seed.utils";

// Statement counting is enabled right after the factory import: late enabling
// counts statements without the timing proxy, and the runner evaluates
// env.config before suites load, so an env flag set here could no longer reach
// the logger (tests construct their own factory with `queryStats: true`).
const { databaseFactory } = await import("@/integrations/drizzle-orm/database.factory");
databaseFactory.enableQueryStats();
const { librariesRepository } = await import("@/repositories/libraries/libraries.repository");
const { collectionRepository } = await import("@/repositories/catalog/collections/collections.repository");
const { genreRepository } = await import("@/repositories/catalog/genres.repository");
const { mediaRepository } = await import("@/repositories/media/media-files/media-files.repository");
const { metadataRepository } = await import("@/repositories/catalog/metadata/metadata.repository");
const { clearSimilarIdsCache } = await import("@/repositories/catalog/metadata/metadata-recommendations.reader");
const { playbackRepository } = await import("@/repositories/playback/playback.repository");
const { watchedHistoryRepository } = await import("@/repositories/users/watched-history/watched-history.repository");
const { workerOperationRepository } = await import("@/repositories/workers/worker-operation/worker-operation.repository");
const { sessionsRepository } = await import("@/repositories/auth/sessions.repository");
const { adminAuditRepository } = await import("@/repositories/admin/admin-audit.repository");
const { getApi16PlaybackView } = await import("@/services/compat/api-1-6-playback-view.reader");
const { SidecarMetadataStorageService } = await import("@/modules/metadata-sidecars/sidecar-metadata-storage.service");
const { playbackProgressService } = await import("@/services/playback/progress/playback-progress.service");
const { resolveProfilePolicy } = await import("@/services/users/profiles/profile-policy.service");
const { listFindings } = await import("@/services/admin/curation/curation.service");
const { loadRelations } = await import("@/repositories/catalog/metadata-relations/metadata-relations.repository");
const { subtitlesRepository } = await import("@/repositories/subtitles/subtitles.repository");
const { preExtractTextSubtitles } = await import("@/modules/subtitles/extract/subtitle-preextraction.service");
const { metadataPersistenceRepository } = await import("@/repositories/catalog/metadata/metadata-persistence.repository");
const { resolveLocalTVShow } = await import("@/services/catalog/metadata/process/lookup.service");
const { createLogger } = await import("@/utils/logging/logger.utils");
const { createInFlightCache } = await import("@/utils/cache/memory.cache");
const { sessionResolver } = await import("@/services/auth/sessions/session-resolver.service");
const { playlistItemsRepository } = await import("@/repositories/playlists/playlist-items.repository");
const { playlistsRepository } = await import("@/repositories/playlists/playlists.repository");
const { downloadsService } = await import("@/modules/downloads/downloads.service");
const { defaultListService } = await import("@/services/playlists/default-list.service");
const { createRouteMediaAccessChecker } = await import("@/api/utils/access-context.utils");
const { downloadsRepository } = await import("@/repositories/downloads/downloads.repository");
const { computeDownloadPathKey, downloadDirectoryForPath, writeDownloadManifest } =
	await import("@/modules/downloads/download-storage.utils");
const { findDownloadSource } = await import("@/modules/downloads/download.runner");
const { assertMediaFileAllowedForProfile } = await import("@/services/users/ratings/content-rating.service");
const { watchedHistoryService } = await import("@/services/users/history/watched-history.service");
const { getApi16DetailsView } = await import("@/services/compat/api-1-6-details.reader");
const { readCatalogFilterValues } = await import("@/repositories/catalog/catalog-filter-options.reader");
const { pluginStorageService } = await import("@/plugins/capabilities/plugin.storage");
const { workerJobRepository } = await import("@/repositories/workers/worker-jobs/worker-jobs.repository");

export const meta = { description: "Statement-count audit (queries per operation, targets gate --strict)" };

const PRE_EXTRACTION_CASE = "preExtractTextSubtitles candidate scan (120 embedded tracks, all cached)";
const FIND_ID_BY_FILE_PATH_CASE = "mediaRepository.findIdByFilePath (existing file)";
const RESOLVE_LOCAL_TV_CASE = "resolveLocalTVShow (existing episode)";
const CREATE_SEASON_EPISODE_CASE = "metadataPersistenceRepository.createSeasonAndEpisode (existing episode)";
const BULK_MARK_WATCHED_CASE = "playbackProgressService.setWatchStateBulk (50 files watched, default-list auto-remove)";
const TERMINAL_EVENT_CASE = "playbackProgressService.updatePlaybackProgress (stop, terminal event)";
const GENRE_PROCESS_CASE = "genreRepository.process (existing + new + duplicate names)";
const COLLECTION_PROCESS_CASE = "collectionRepository.process (existing + new + duplicate names)";
const UPDATE_AND_READ_CASE = "metadataRepository.updateAndRead (overview + matchScore edit)";
const FLAG_MISSING_TRANSLATION_CASE = "metadataRepository.flagMissingTranslation (unflagged title)";
const REMATCH_PROVIDER_METADATA_CASE = "metadataPersistenceRepository.rematchProviderMetadata (existing title)";
const API_KEY_AUTH_CASE = "sessionResolver.fromApiKey (warm authenticate cache)";
/** The seeded profile's owner (see seedProfile) and the raw key inserted for the auth case. */
const API_KEY_OWNER_ID = "user-profile-1";
const API_KEY_RAW = "rv_bench-query-count-key";

/** Minimal process state for the local-TV probe: its hit path only reads the logger. */
function localTVShowState(): MetadataProcessState {
	return {
		logger: createLogger("query-count"),
		enqueueImages: () => Promise.resolve(),
		enqueueManyImages: () => Promise.resolve(),
		baseMetadataProcesses: createInFlightCache<CreatedProviderMetadata>(),
		imageEnqueueProcesses: createInFlightCache<void>(),
	};
}
const PROFILE_ID = "profile-1";
const MOVIE_ID = "meta-0000001";
const LIBRARY_ID = "lib-bench";
const BATCH_SIZE = 50;
const BATCH_IDS = Array.from({ length: BATCH_SIZE }, (_, i) => `meta-${String(i).padStart(7, "0")}`);
/** A full 5000-title collection: the list relation reader runs 3 statements per `queryChunkSize` chunk. */
const LARGE_IDS = Array.from({ length: 5000 }, (_, i) => `meta-${String(i).padStart(7, "0")}`);
/** A dedicated id range for the bulk mark-watched case, so its writes cannot change earlier cases. */
const BULK_WATCHED_METADATA_IDS = Array.from({ length: BATCH_SIZE }, (_, i) => `meta-${String(100 + i).padStart(7, "0")}`);
const BULK_WATCHED_FILE_IDS = BULK_WATCHED_METADATA_IDS.map((id) => `mf-${id}`);
/** Dedicated file for the terminal-event case: no seeded progress (201 % 5 != 0) and clear of the bulk ids. */
const TERMINAL_EVENT_FILE_ID = "mf-meta-0000201";
/** Dedicated ids for the metadata-write cases, clear of every earlier case's titles. */
const METADATA_WRITE_REMATCH_ID = "meta-0000150";
const METADATA_WRITE_UPDATE_ID = "meta-0000151";
const METADATA_WRITE_FLAG_ID = "meta-0000152";
const DOWNLOAD_PREPARE_SHARED_CASE = "downloadsService.prepare (shared completed artifact reuse)";
const DOWNLOAD_PREPARE_FRESH_CASE = "downloadsService.prepare (fresh pending download)";
/** Dedicated seeded files for the download-prepare cases; their writes run last. */
const DOWNLOAD_SHARED_FILE_ID = "mf-meta-0000301";
const DOWNLOAD_SHARED_SOURCE_PATH = "/media/m-301.mkv";
const DOWNLOAD_SHARED_FILE_NAME = "m-301.720p-mobile.mp4";
const DOWNLOAD_FRESH_FILE_ID = "mf-meta-0000302";
const DOWNLOAD_QUEUE_SEASON_CASE = "downloadsService.queueSeason (10 episodes, forced)";
/** The seeded series' first season (see seedCatalog's series option): ten episodes, one file each. */
const DOWNLOAD_SEASON_ID = "season-0-0";
/** The seeded media files' file_size (see seedCatalog): the manifest records the same source size. */
const SEEDED_SOURCE_SIZE = 4_000_000_000;
const FIND_DOWNLOAD_SOURCE_CASE = "findDownloadSource (flat source fields)";
const MEDIA_FILE_ALLOWED_CASE = "assertMediaFileAllowedForProfile (restricted policy object)";
const MEDIA_FILE_ALLOWED_RESTRICTED_CASE = "assertMediaFileAllowedForProfile (restricted profile)";
const ROUTE_ACCESS_SEASON_CASE = "createRouteMediaAccessChecker (10 episodes, restricted profile)";
const PLAYLIST_PAGE_CASE = "playlistItemsRepository.findVisiblePage (default filters, 100 items)";
const DEFAULT_LIST_PAGE_CASE = "defaultListService.listItems (warm default list)";
const SYNC_WATCHED_HISTORY_CASE = "watchedHistoryService.sync (record play)";
const PROFILE_KIDS_ID = "profile-kids";
const PROFILE_KIDS_POLICY_ID = "policy-bench-kids";
const SEASON_FILE_IDS = Array.from({ length: 10 }, (_, index) => `mf-episode-0-0-${index}`);
/** Dedicated seeded files for the narrow-read cases; the sync case writes, so it runs last. */
const ALLOWED_MEDIA_FILE_ID = "mf-meta-0000304";
const SYNC_HISTORY_FILE_ID = "mf-meta-0000303";
const DETAILS_VIEW_CASE = "getApi16DetailsView (series, profile sections)";
const PLUGIN_STORAGE_SET_CASE = "pluginStorageService.set (quota, warm byte totals)";
const PLUGIN_STORAGE_UPDATE_CASE = "pluginStorageService.update (quota, warm byte totals)";
/** Dedicated plugin for the storage cases; their writes run last and touch no seeded rows. */
const PLUGIN_STORAGE_PLUGIN_ID = "org.reelvault.bench-storage";
const PLUGIN_STORAGE_QUOTA = 1_048_576;
const EXPLICIT_FIELDS_CASE = "loadRelations (50 ids, explicit fields, all relations)";
const METADATA_FACETS_CASE = "metadataRepository.findFacets (non-default metadata facets)";
const CATALOG_FILTER_OPTIONS_CASE = "readCatalogFilterValues (all options)";
const WORKER_CLAIM_BLOCKED_CASE = "workerJobRepository.claimNextBatch (6 blocked roots with dependent chains)";
const WORKER_POLL_PROBE_CASE = "workerJobRepository.findPendingWorkerIdsAmong (24 registered workers)";
const SIMILAR_PAGES_CASE = "metadataRepository.getMoreLikeThis (limit 24 after limit 12)";

interface OperationCase {
	name: string;
	/** Post-optimization statement budget; null = audit only, no gate. */
	target: number | null;
	/** Runs before the counter reset (e.g. to warm a cache) — not measured. */
	warmup?: (() => Promise<unknown>) | undefined;
	run: () => Promise<unknown>;
}

interface OperationResult {
	name: string;
	statements: number;
	target: number | null;
	ms: number;
	ok: boolean;
}

function createSidecarFixture() {
	const sidecarFiles = Array.from({ length: 20 }, (_, index) => ({
		filePath: `/media/show/Season 0${Math.floor(index / 10) + 1}/episode-${index}.mkv`,
		metadataId: "show-0",
		movieId: null,
		episodeId: `episode-0-${Math.floor(index / 10)}-${index % 10}`,
	}));
	const sidecarStorage = new SidecarMetadataStorageService(
		{
			saveMovie: () => Promise.resolve({ documentPath: "", writtenFiles: [] }),
			saveSeries: () => Promise.resolve({ documentPath: "", writtenFiles: [] }),
			saveSeason: () => Promise.resolve({ documentPath: "", writtenFiles: [] }),
			saveEpisode: () => Promise.resolve({ documentPath: "", writtenFiles: [] }),
		} satisfies SidecarMetadataWriter,
		{
			saveTitleArtwork: () => Promise.resolve([]),
			saveSeasonArtwork: () => Promise.resolve([]),
			saveEpisodeArtwork: () => Promise.resolve([]),
		} satisfies SidecarArtworkWriter,
	);

	return { sidecarFiles, sidecarStorage };
}

type SidecarFixture = ReturnType<typeof createSidecarFixture>;

/** Scan/ingest existence probes: each consumes only an id, so each is one statement. */
function ingestProbeCases(): OperationCase[] {
	return [
		{
			// The scanner tests existence per file; only the id column may be read.
			name: FIND_ID_BY_FILE_PATH_CASE,
			target: 1,
			run: () => mediaRepository.findIdByFilePath("/media/episode-0-0-0.mkv"),
		},
		{
			// A local episode hit needs only its id: one joined statement, not a
			// season read plus the hydrated episode read.
			name: RESOLVE_LOCAL_TV_CASE,
			target: 1,
			run: () =>
				resolveLocalTVShow(localTVShowState(), {
					existing: { id: "show-0", title: "Series 0", releaseDate: "2024-01-01" },
					parsed: { title: "Series 0", type: "tv_show", season: 1, episode: 1 },
				}),
		},
		{
			// The whole ingest upsert for an already-imported episode; the
			// existence probe inside it is one narrow read.
			name: CREATE_SEASON_EPISODE_CASE,
			target: 7,
			run: () =>
				metadataPersistenceRepository.createSeasonAndEpisode({
					metadataId: "show-0",
					seasonInfo: { externalId: "s1", seasonNumber: 1, name: "Season 1" },
					episodeInfo: { externalId: "e1", seasonNumber: 1, episodeNumber: 1, name: "Episode 1" },
				}),
		},
	];
}

/** Provider-sync writes: the named-entity upsert returns its rows, so no case re-selects them. */
function providerSyncCases(): OperationCase[] {
	return [
		{
			// Provider sync upserts the named entities and carries their ids from
			// the upsert itself: entity upsert, provider upsert, provider links
			// and title links — no re-select of the just-upserted genres. The
			// seeded "Genre 0" exercises the conflict-update row, the duplicate
			// alpha name exercises name-keyed dedupe under two provider ids.
			name: GENRE_PROCESS_CASE,
			target: 4,
			run: () =>
				genreRepository.process({
					metadataId: MOVIE_ID,
					providerName: "bench-provider",
					items: [
						{ id: "bench-genre-existing", name: "Genre 0" },
						{ id: "bench-genre-alpha-1", name: "Bench Sync Genre Alpha" },
						{ id: "bench-genre-alpha-2", name: "Bench Sync Genre Alpha" },
						{ id: "bench-genre-beta", name: "Bench Sync Genre Beta" },
					],
				}),
		},
		{
			// Same provider-sync pipeline for collections, plus the sort-order
			// read its association writer needs before inserting the links.
			name: COLLECTION_PROCESS_CASE,
			target: 5,
			run: () =>
				collectionRepository.process({
					metadataId: MOVIE_ID,
					providerName: "bench-provider",
					collections: [
						{ id: "bench-col-existing", name: "Collection 0" },
						{ id: "bench-col-alpha-1", name: "Bench Sync Collection Alpha" },
						{ id: "bench-col-alpha-2", name: "Bench Sync Collection Alpha" },
					],
				}),
		},
	];
}

/** Metadata scalar writes: the catalog counters follow the written row, so no case re-reads the row after the update. */
function metadataWriteCases(): OperationCase[] {
	return [
		{
			name: REMATCH_PROVIDER_METADATA_CASE,
			target: 19,
			run: () =>
				metadataPersistenceRepository.rematchProviderMetadata({
					metadataId: METADATA_WRITE_REMATCH_ID,
					type: "movie",
					providerName: "bench-provider",
					metadata: { externalId: "bench-rematch-150", title: "Benchmark Title 150", releaseDate: "2024-01-01" },
					matchScore: 0.5,
				}),
		},
		{
			name: UPDATE_AND_READ_CASE,
			target: 4,
			run: () => metadataRepository.updateAndRead(METADATA_WRITE_UPDATE_ID, { overview: "Bench overview edit", matchScore: 0.5 }),
		},
		{
			name: FLAG_MISSING_TRANSLATION_CASE,
			target: 2,
			run: () => metadataRepository.flagMissingTranslation(METADATA_WRITE_FLAG_ID),
		},
	];
}

/**
 * The ranked similar-id window is cached once per title: the limit-12 warmup
 * pays the source-trait and scoring statements, so the measured limit-24 page
 * must only hydrate its ids. The limit-24 page has to extend the limit-12 page.
 */
function similarTitlesCases(): OperationCase[] {
	let firstPageIds: string[] = [];

	return [
		{
			name: SIMILAR_PAGES_CASE,
			target: 4,
			warmup: async () => {
				clearSimilarIdsCache();
				const page = await metadataRepository.getMoreLikeThis({ metadataId: MOVIE_ID, limit: 12, offset: 0 });
				firstPageIds = page.data.map((row) => row.id);
			},
			run: async () => {
				const page = await metadataRepository.getMoreLikeThis({ metadataId: MOVIE_ID, limit: 24, offset: 0 });
				const pageIds = page.data.map((row) => row.id);
				console.log(`[query-count] similar pages: limit12=${firstPageIds.length} ids, limit24=${pageIds.length} ids, total=${page.total}`);
				if (pageIds.slice(0, firstPageIds.length).join("\u0000") !== firstPageIds.join("\u0000")) {
					throw new Error("[query-count] similar limit-24 page does not extend the limit-12 page");
				}

				return page;
			},
		},
	];
}

/**
 * Every track is already cached (the sidecar probe always hits), so the pass
 * walks all 120 candidates looking for an uncached one; the media file path
 * must ride that candidate statement instead of a lookup per candidate.
 */
const PRE_EXTRACTION_DEPENDENCIES: SubtitlePreExtractionDependencies = {
	findCandidates: async (limit, after) => await subtitlesRepository.findEmbeddedCandidates(limit, after),
	resolveMediaFilePath: (mediaFilePath: string) => Promise.resolve(mediaFilePath),
	scanCachedVtt: () => Promise.resolve({ paths: new Set<string>(), bytes: 0 }),
	vttLocationsFor: () => ({
		locationsFor: (subtitleId: string) => ({
			locations: [{ path: subtitleId, root: "" }],
			sidecar: { path: subtitleId, root: "" },
		}),
	}),
	hasSidecarCachedVtt: () => Promise.resolve(true),
	extract: () => Promise.resolve(null),
	getConcurrency: () => 1,
	cursor: { position: undefined },
};

function repositoryOperationCases(): OperationCase[] {
	return [
		{
			name: "metadataRepository.findPage (24, full)",
			target: 5,
			run: () => metadataRepository.findPage({ limit: 24 }),
		},
		{
			// Root row and all ten relations ride one prepared statement.
			name: "metadataRepository.findById (movie detail)",
			target: 1,
			run: () => metadataRepository.findById({ primaryId: MOVIE_ID }),
		},
		{
			name: "librariesRepository.findByIdForRead (fields=id,type)",
			target: 1,
			run: () => librariesRepository.findByIdForRead(LIBRARY_ID, { fields: "id,type" }),
		},
		{
			// The named-entity detail read goes through the table-access by-id
			// reader, which serves the default projection from a prepared statement.
			name: "genreRepository.findByIdForRead (default projection)",
			target: 1,
			run: () => genreRepository.findByIdForRead("genre-0"),
		},
		{
			// One page, its count, and the blocked paths of the one library on it.
			name: "curation listFindings (one library)",
			target: 3,
			run: () => listFindings({ libraryId: LIBRARY_ID }),
		},
		{
			name: "collectionRepository.findPage (24, cold count)",
			target: 4,
			run: () => collectionRepository.findPage({ limit: 24 }),
		},
		{
			name: "collectionRepository.findPage (24, warm count cache)",
			target: 2,
			warmup: () => collectionRepository.findPage({ limit: 24 }),
			run: () => collectionRepository.findPage({ limit: 24 }),
		},
		{
			name: "workerOperationRepository.list (24, cold count)",
			target: 2,
			run: () => workerOperationRepository.list({ limit: 24 }),
		},
		{
			name: "workerOperationRepository.list (24, warm count cache)",
			target: 1,
			warmup: () => workerOperationRepository.list({ limit: 24 }),
			run: () => workerOperationRepository.list({ limit: 24 }),
		},
		{
			name: "sessionsRepository.findActivePageByUserId (cold count)",
			target: 2,
			run: () => sessionsRepository.findActivePageByUserId(PROFILE_ID, { limit: 24 }),
		},
		{
			name: "sessionsRepository.findActivePageByUserId (warm count cache)",
			target: 1,
			warmup: () => sessionsRepository.findActivePageByUserId(PROFILE_ID, { limit: 24 }),
			run: () => sessionsRepository.findActivePageByUserId(PROFILE_ID, { limit: 24 }),
		},
		{
			name: "adminAuditRepository.findMany (cold count)",
			target: 2,
			run: () => adminAuditRepository.findMany({ page: 1, limit: 20 }),
		},
		{
			name: "adminAuditRepository.findMany (warm count cache)",
			target: 1,
			warmup: () => adminAuditRepository.findMany({ page: 1, limit: 20 }),
			run: () => adminAuditRepository.findMany({ page: 1, limit: 20 }),
		},
		{
			name: "mediaRepository.findPage (24)",
			target: 6,
			run: () => mediaRepository.findPage({ limit: 24 }),
		},
		{
			// Single-row ids ride one JSON bundle statement (row + four relations)
			// instead of the row plus four batched relation reads.
			name: "mediaRepository.findByIdForRead (single row)",
			target: 1,
			run: () => mediaRepository.findByIdForRead("mf-episode-0-0-0"),
		},
		...ingestProbeCases(),
		{
			// Session start: the file, its relation bundle, the viewer's saved
			// position, the title-level resume check and the per-title stream
			// preferences ride one statement (the profile preferences read is
			// cached and separate).
			name: "mediaRepository.findPlaybackSessionData (session start)",
			target: 1,
			run: () => mediaRepository.findPlaybackSessionData("mf-meta-0000000", PROFILE_ID, 120),
		},
		{
			// Discover's two "recently added" lists share one row read and one
			// relation load; each type keeps its own ranking statement.
			name: "metadataRepository.findRecentlyAddedByTypes (movie+tv, 50)",
			target: 6,
			run: () => metadataRepository.findRecentlyAddedByTypes(["movie", "tv_show"], 50),
		},
		{
			name: PRE_EXTRACTION_CASE,
			target: 1,
			run: () => preExtractTextSubtitles(PRE_EXTRACTION_DEPENDENCIES),
		},
		{
			// The batched list reader binds the id list as one JSON parameter, so
			// the whole 5,000-id list runs as 3 prepared statements.
			name: "loadRelations (5000 ids, batched list reader)",
			target: 3,
			run: () => loadRelations(LARGE_IDS),
		},
		{
			// Explicit fields keep one statement per relation (5 junction + 5
			// relation), with the id list bound as a single JSON parameter.
			name: EXPLICIT_FIELDS_CASE,
			target: 10,
			run: () =>
				loadRelations(BATCH_IDS, undefined, {
					fields: ["collections", "companies", "genres", "keywords", "cast", "crew", "images", "rating", "providers", "lockedFields"],
					relations: {},
				}),
		},
		...facetAndFilterOptionCases(),
		// Provider-sync cases run last among the read cases: they write links for MOVIE_ID.
		...providerSyncCases(),
		// Metadata-write cases run after them on dedicated ids, so their writes cannot disturb earlier cases.
		...metadataWriteCases(),
	];
}

/** Catalog aggregate reads: the metadata facets and the titledWithFiles scans fuse into one pass each. */
function facetAndFilterOptionCases(): OperationCase[] {
	return [
		{
			// Seven metadata-only facets over one shared (empty) filter set ride one
			// conditional aggregate pass; junction and stream facets stay separate.
			name: METADATA_FACETS_CASE,
			target: 1,
			run: () => metadataRepository.findFacets({}, ["decade", "year", "type", "status", "hasPoster", "watched", "rating"], PROFILE_ID),
		},
		{
			// Years/rating range, decades and statuses are one titledWithFiles pass;
			// genres, libraries, streams and HDR keep their own grouped scans.
			name: CATALOG_FILTER_OPTIONS_CASE,
			target: 10,
			run: () => readCatalogFilterValues(),
		},
	];
}

/** One authorized request through the resolver, exactly as the auth middleware derives it. */
function resolveApiKeyRequest() {
	return sessionResolver.fromApiKey(new Request("http://localhost/v1/me", { headers: { "x-api-key": API_KEY_RAW } }), API_KEY_RAW, null);
}

/** API-key auth: with the authenticate cache warm, resolving the owner must ride the cache alone. */
function apiKeyAuthCases(): OperationCase[] {
	return [
		{
			name: API_KEY_AUTH_CASE,
			target: 0,
			// The first call fills the authenticate cache; the second proves the warm path is the one measured.
			warmup: async () => {
				await resolveApiKeyRequest();
				await resolveApiKeyRequest();
			},
			run: () => resolveApiKeyRequest(),
		},
	];
}

/** A completed artifact on disk plus its row: the unmeasured half of the shared-reuse prepare case. */
async function seedSharedDownloadArtifact(): Promise<void> {
	const directory = downloadDirectoryForPath(DOWNLOAD_SHARED_SOURCE_PATH, "720p-mobile");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, DOWNLOAD_SHARED_FILE_NAME), "video-bytes");
	await writeDownloadManifest({
		directory,
		pathKey: computeDownloadPathKey(DOWNLOAD_SHARED_SOURCE_PATH, "720p-mobile"),
		filePath: DOWNLOAD_SHARED_SOURCE_PATH,
		sourceSize: SEEDED_SOURCE_SIZE,
		sourceMtimeMs: null,
		quality: "720p-mobile",
		fileName: DOWNLOAD_SHARED_FILE_NAME,
		profileId: PROFILE_ID,
	});
	await downloadsRepository.insert({
		profileId: PROFILE_ID,
		mediaFileId: DOWNLOAD_SHARED_FILE_ID,
		quality: "720p-mobile",
		status: "completed",
		progressPercent: 100,
		sizeBytes: 11,
		fileName: DOWNLOAD_SHARED_FILE_NAME,
	});
}

/** Download prepare: the shared-reuse path (completed candidate found) and the fresh pending path. Both write, so they run last. */
function downloadOperationCases(): OperationCase[] {
	return [
		{
			// The shared reuse: one dedupe statement and one completed lookup on the
			// already-resolved source, and the view rides the insert's own values.
			name: DOWNLOAD_PREPARE_SHARED_CASE,
			target: 7,
			warmup: seedSharedDownloadArtifact,
			run: () => downloadsService.prepare(PROFILE_ID, DOWNLOAD_SHARED_FILE_ID),
		},
		{
			name: DOWNLOAD_PREPARE_FRESH_CASE,
			target: 11,
			run: () => downloadsService.prepare(PROFILE_ID, DOWNLOAD_FRESH_FILE_ID),
		},
		{
			// Ten episode prepares in one forced season queue (the seeded files exceed the
			// default storage cap together, so `force` is what a user forcing this season sends).
			// The warmup shrinks the ten files first: at the seeded 4 GB each the real
			// disk-space guard would refuse most episodes on a small volume, and the case
			// would measure refusals instead of the queue. The library policies load once
			// for the season instead of once per episode.
			name: DOWNLOAD_QUEUE_SEASON_CASE,
			target: 86,
			warmup: () =>
				Promise.resolve(databaseFactory.sqlite.prepare("UPDATE media_files SET file_size = 1000 WHERE id LIKE 'mf-episode-0-0-%'").run()),
			run: () => downloadsService.queueSeason(PROFILE_ID, { seasonId: DOWNLOAD_SEASON_ID, force: true }, () => Promise.resolve()),
		},
	];
}

function playbackOperationCases(sidecar: SidecarFixture): OperationCase[] {
	return [
		{
			name: "watchedHistoryRepository.findPage (50)",
			target: 3,
			run: () => watchedHistoryRepository.findPage(PROFILE_ID, { limit: 50 }),
		},
		{
			// The statement also carries the title row (type + numbering mode),
			// so the row lookup costs no extra round trip.
			name: "playbackRepository.findSmartPlayData (single id)",
			target: 1,
			run: () => playbackRepository.findSmartPlayData(MOVIE_ID, PROFILE_ID),
		},
		{
			// The batch statement carries the media files, the profile's progress,
			// the title rows and the seasons/episodes arrays;
			// the one additional read is the coalesced smart-play preferences.
			// The content-ceiling check resolves the profile policy from the
			// profile cache the auth derive already filled; the warmup refills it
			// past its TTL so the measured run pays no cold profile lookup.
			name: `playbackProgressService.getSmartPlayBatch (${BATCH_SIZE} ids)`,
			target: 2,
			warmup: () => resolveProfilePolicy(PROFILE_ID),
			run: () => playbackProgressService.getSmartPlayBatch(BATCH_IDS, PROFILE_ID),
		},
		{
			// A batch containing a series used to run separate seasons/episodes and
			// metadata statements; both now ride the batch statement.
			name: "playbackProgressService.getSmartPlayBatch (series batch)",
			target: 1,
			run: () => playbackProgressService.getSmartPlayBatch(["show-0"], PROFILE_ID),
		},
		{
			// The dependent reads — titles, files, regular seasons/episodes and
			// backdrops — ride one statement over the same id list, so the page
			// read and it remain.
			name: "playbackRepository.findContinueWatchingData (12)",
			target: 2,
			run: () => playbackRepository.findContinueWatchingData(PROFILE_ID, 12),
		},
		{
			// The context bundle reads the file, its relations, its markers, the
			// root metadata row and the episode with its files in one statement;
			// the overview carries its media+progress, seasons+episodes and the
			// next-episode resolution in one; the preferences read remains — so
			// 3 statements.
			name: "getApi16PlaybackView (episode → next)",
			target: 3,
			run: () => getApi16PlaybackView("mf-episode-0-0-0", PROFILE_ID),
		},
		{
			name: "sidecarMetadataStorage.saveLibraryMedia (20 episode files)",
			target: 6,
			run: () =>
				sidecar.sidecarStorage.saveLibraryMedia(
					{ metadataStorageMode: "sidecar", paths: [{ path: "/media", metadataStorageMode: null }] },
					sidecar.sidecarFiles,
				),
		},
		{
			// A mid-title stop: the progress upsert plus the one terminal-event
			// insert. The dedicated file carries no seeded progress and no other
			// case writes it, so the event insert is the only terminal statement.
			name: TERMINAL_EVENT_CASE,
			target: 3,
			run: () =>
				playbackProgressService.updatePlaybackProgress(TERMINAL_EVENT_FILE_ID, { position: 600 }, PROFILE_ID, {
					sessionId: "bench-terminal-session",
					eventKind: "stop",
				}),
		},
		{
			// Last case: it writes. The warmup enables watch-list auto-removal and
			// puts the fifty titles on the default list (unmeasured), so the measured run
			// walks the post-write smart-play pass over fifty titles.
			name: BULK_MARK_WATCHED_CASE,
			target: 7,
			warmup: async () => {
				// The default list removes watched titles by default, so seeding it is the whole setup.
				const playlist = await playlistsRepository.ensureDefaultForProfile(PROFILE_ID);
				const start = await playlistItemsRepository.nextPosition(playlist.id);
				await playlistItemsRepository.insertManyIgnoringDuplicates(
					BULK_WATCHED_METADATA_IDS.map((metadataId, index) => ({
						playlistId: playlist.id,
						metadataId,
						position: start + index,
						addedAt: new Date(),
					})),
				);
			},
			run: () => playbackProgressService.setWatchStateBulk({ ids: BULK_WATCHED_FILE_IDS, watched: true }, PROFILE_ID),
		},
	];
}

/** Records one play of the dedicated sync file against the seeded profile. */
function recordPlay() {
	return watchedHistoryService.sync({ mediaFileId: SYNC_HISTORY_FILE_ID }, PROFILE_ID);
}

/** Internal narrow reads: each consumer needs only flat columns of one media file, so each read is the whole case. */
function narrowConsumerCases(): OperationCase[] {
	const restrictedPolicy = { allowedRatings: new Set(["G", "PG"]), includeUnrated: true };
	const assertAllowed = () => assertMediaFileAllowedForProfile(PROFILE_ID, ALLOWED_MEDIA_FILE_ID, restrictedPolicy);

	return [
		{
			// The download source read: path, duration, name, size and stored mtime in one statement.
			name: FIND_DOWNLOAD_SOURCE_CASE,
			target: 1,
			run: () => findDownloadSource(DOWNLOAD_FRESH_FILE_ID),
		},
		{
			// The media-file ceiling guard: the file lookup carries only id + metadataId.
			// The warmup fills the profile cache, so the measured run is the file lookup alone.
			name: MEDIA_FILE_ALLOWED_CASE,
			target: 1,
			warmup: assertAllowed,
			run: assertAllowed,
		},
		{
			// A truly restricted profile: the file identity lookup and the title rating read are both counted.
			name: MEDIA_FILE_ALLOWED_RESTRICTED_CASE,
			target: 2,
			warmup: () => resolveProfilePolicy(PROFILE_KIDS_ID),
			run: () => assertMediaFileAllowedForProfile(PROFILE_KIDS_ID, ALLOWED_MEDIA_FILE_ID, restrictedPolicy),
		},
		{
			// Ten episodes share one show title: one identity read per file and one shared rating read.
			name: ROUTE_ACCESS_SEASON_CASE,
			target: 11,
			warmup: () => resolveProfilePolicy(PROFILE_KIDS_ID),
			run: async () => {
				const check = createRouteMediaAccessChecker({ user: { id: API_KEY_OWNER_ID }, profile: { id: PROFILE_KIDS_ID } }, "download");
				for (const fileId of SEASON_FILE_IDS) await check(fileId);
			},
		},
		{
			// History sync: the existence probe carries only id + metadataId before the write.
			// The warmup records once and fills the profile cache.
			name: SYNC_WATCHED_HISTORY_CASE,
			target: 2,
			warmup: recordPlay,
			run: recordPlay,
		},
	];
}

/**
 * Plugin storage writes under a manifest quota. The warmup fills the per-plugin
 * byte-total cache, so the measured run pays only the current-value read and
 * the upsert — no per-plugin SUM scans over key-value entries or blobs.
 */
function pluginStorageCases(): OperationCase[] {
	return [
		{
			name: PLUGIN_STORAGE_SET_CASE,
			target: 2,
			warmup: () => pluginStorageService.set(PLUGIN_STORAGE_PLUGIN_ID, "bench-seed", "seed", PLUGIN_STORAGE_QUOTA),
			run: () => pluginStorageService.set(PLUGIN_STORAGE_PLUGIN_ID, "bench-set", "value", PLUGIN_STORAGE_QUOTA),
		},
		{
			name: PLUGIN_STORAGE_UPDATE_CASE,
			target: 2,
			warmup: () => pluginStorageService.set(PLUGIN_STORAGE_PLUGIN_ID, "bench-counter", 1, PLUGIN_STORAGE_QUOTA),
			run: () =>
				pluginStorageService.update(
					PLUGIN_STORAGE_PLUGIN_ID,
					"bench-counter",
					(current) => (typeof current === "number" ? current + 1 : 1),
					PLUGIN_STORAGE_QUOTA,
				),
		},
	];
}

/**
 * Six pending roots whose parent failed, each with a three-deep pending
 * dependent chain, plus one claimable job. The dependents run in the future
 * so they are cascade victims, never candidates. Seeded in the warmup, so the
 * measured claim is the one pass that cancels every root.
 */
function seedWorkerClaimBlocked(): void {
	const now = Math.floor(Date.now() / 1000);
	const insertJob = databaseFactory.sqlite.prepare(
		"INSERT INTO worker_jobs (id, worker_id, operation_id, depends_on_job_id, data, status, run_at, created_at, updated_at) VALUES (?, 'bench-claim-worker', 'bench-claim-op', ?, '{}', ?, ?, ?, ?)",
	);
	databaseFactory.sqlite
		.prepare(
			"INSERT INTO worker_operations (id, type, status, total_items, pending_items, failed_items, created_at, updated_at) VALUES ('bench-claim-op', 'test', 'running', 26, 25, 1, ?, ?)",
		)
		.run(now, now);
	insertJob.run("bench-claim-failed-parent", null, "failed", now - 10, now - 10, now - 10);
	let createdAt = now - 9;
	for (let root = 0; root < 6; root++) {
		const rootId = `bench-claim-root-${root}`;
		insertJob.run(rootId, "bench-claim-failed-parent", "pending", now - 10, createdAt, createdAt);
		createdAt++;
		let parentId = rootId;
		for (let depth = 0; depth < 3; depth++) {
			const dependentId = `${rootId}-d${depth}`;
			insertJob.run(dependentId, parentId, "pending", now + 3600, createdAt, createdAt);
			createdAt++;
			parentId = dependentId;
		}
	}
	insertJob.run("bench-claim-runnable", null, "pending", now - 10, createdAt, createdAt);
}

/** One due pending job for the poll probe's first worker; the other 23 probe workers stay idle. */
function seedWorkerPollProbe(): void {
	const now = Math.floor(Date.now() / 1000);
	databaseFactory.sqlite
		.prepare(
			"INSERT INTO worker_jobs (id, worker_id, operation_id, depends_on_job_id, data, status, run_at, created_at, updated_at) VALUES ('bench-poll-job', 'bench-poll-a', NULL, NULL, '{}', 'pending', ?, ?, ?)",
		)
		.run(now - 10, now - 10, now - 10);
}

const WORKER_POLL_PROBE_IDS = ["bench-poll-a", ...Array.from({ length: 23 }, (_, index) => `bench-poll-empty-${index}`)];

/** Worker claim over a poisoned dependency subtree: every blocked root cancels with its chain, then the runnable job claims. */
function workerClaimCases(): OperationCase[] {
	return [
		{
			name: WORKER_POLL_PROBE_CASE,
			// One statement for the whole registered set: the per-worker EXISTS probes
			// ride a single json_each scan instead of one query per worker.
			target: 1,
			warmup: () => Promise.resolve(seedWorkerPollProbe()),
			run: () => workerJobRepository.findPendingWorkerIdsAmong(WORKER_POLL_PROBE_IDS),
		},
		{
			name: WORKER_CLAIM_BLOCKED_CASE,
			// Six blocked roots: the recover/candidate/parent reads, one bulk root
			// UPDATE, the cascade walk (one SELECT per level, one UPDATE), the
			// operation counters and the claim itself.
			target: 16,
			warmup: () => Promise.resolve(seedWorkerClaimBlocked()),
			run: () =>
				workerJobRepository.claimNextBatch(
					{ workerId: "bench-claim-worker", runnerId: "bench-claim-runner", concurrency: 10, timeoutMs: 60_000, now: new Date() },
					5,
				),
		},
	];
}

/** Playlist pages: the default-filter visible page runs one count aggregate; the default list reads its row once. */
function playlistPageCases(): OperationCase[] {
	let seeded = false;

	return [
		{
			name: PLAYLIST_PAGE_CASE,
			target: 3,
			warmup: async () => {
				if (seeded) return;
				seeded = true;
				const playlist = await playlistsRepository.insert({
					id: "playlist-bench-page",
					profileId: PROFILE_ID,
					kind: "custom",
					name: "Bench Page",
					description: null,
					autoRemoveWatched: false,
				});
				await playlistItemsRepository.insertManyIgnoringDuplicates(
					BATCH_IDS.map((metadataId, index) => ({
						playlistId: playlist.id,
						metadataId,
						position: index,
						addedAt: new Date(),
					})),
				);
			},
			run: () => playlistItemsRepository.findVisiblePage("playlist-bench-page", undefined, { offset: 0, limit: 100 }),
		},
		{
			name: DEFAULT_LIST_PAGE_CASE,
			target: 4,
			warmup: async () => {
				await resolveProfilePolicy(PROFILE_ID);
				await playlistsRepository.ensureDefaultForProfile(PROFILE_ID);
			},
			run: () => defaultListService.listItems(PROFILE_ID, {}),
		},
	];
}

/** The title details view for a seeded series: detail row, policy, preferences and the aggregate section reads. */
function detailsViewCases(): OperationCase[] {
	return [
		{
			// Detail row, profile policy, smart-play preferences and the one
			// bundle statement (seasons/episodes/files/progress/watched).
			name: DETAILS_VIEW_CASE,
			target: 4,
			run: () => getApi16DetailsView("show-0", PROFILE_ID),
		},
	];
}

async function measureOperation(operationCase: OperationCase): Promise<OperationResult> {
	if (operationCase.warmup) await operationCase.warmup();

	databaseFactory.resetQueryStats();
	const start = performance.now();
	await operationCase.run();
	const ms = performance.now() - start;
	const { queryCount } = databaseFactory.getQueryStats();
	const ok = operationCase.target === null || queryCount <= operationCase.target;

	return { name: operationCase.name, statements: queryCount, target: operationCase.target, ms, ok };
}

function printOperationTable(results: OperationResult[]): void {
	const tableRows = results.map((result) => {
		const target = result.target === null ? "-" : String(result.target);
		let status = "audit";
		if (result.target !== null) status = result.ok ? "ok" : "over";

		return [result.name, String(result.statements), target, result.ms.toFixed(2), status];
	});
	printTable(
		"Statements per operation (target = post-optimization budget)",
		["operation", "statements", "target", "ms", "status"],
		tableRows,
	);
}

/** Prints the over-budget operations and returns them. */
function reportBudget(results: OperationResult[]): OperationResult[] {
	const failing = results.filter((result) => !result.ok);
	if (failing.length > 0) {
		console.log(`\n[query-count] ${failing.length}/${results.length} operations over budget:`);
		for (const result of failing) console.log(`  - ${result.name}: ${String(result.statements)} > ${String(result.target)}`);
	} else {
		console.log(`\n[query-count] all ${results.length} operations within budget.`);
	}

	return failing;
}

/** One measured case by name; a missing case fails the task instead of silently dropping its metric. */
function findCase(results: OperationResult[], name: string): OperationResult {
	const found = results.find((result) => result.name === name);
	if (!found) throw new Error(`[query-count] ${name} case did not run`);

	return found;
}

/** Metrics for the narrow reads, playlist pages and the restricted-profile access cases. */
function narrowConsumerMetrics(results: OperationResult[]) {
	const findDownloadSourceResult = findCase(results, FIND_DOWNLOAD_SOURCE_CASE);
	const mediaFileAllowed = findCase(results, MEDIA_FILE_ALLOWED_CASE);
	const mediaFileAllowedRestricted = findCase(results, MEDIA_FILE_ALLOWED_RESTRICTED_CASE);
	const routeAccessSeason = findCase(results, ROUTE_ACCESS_SEASON_CASE);
	const playlistPage = findCase(results, PLAYLIST_PAGE_CASE);
	const defaultListPage = findCase(results, DEFAULT_LIST_PAGE_CASE);
	const syncWatchedHistory = findCase(results, SYNC_WATCHED_HISTORY_CASE);

	return {
		[`${FIND_DOWNLOAD_SOURCE_CASE} statements`]: metric(findDownloadSourceResult.statements, false),
		[`${FIND_DOWNLOAD_SOURCE_CASE} ms`]: metric(findDownloadSourceResult.ms, false),
		[`${MEDIA_FILE_ALLOWED_CASE} statements`]: metric(mediaFileAllowed.statements, false),
		[`${MEDIA_FILE_ALLOWED_CASE} ms`]: metric(mediaFileAllowed.ms, false),
		[`${MEDIA_FILE_ALLOWED_RESTRICTED_CASE} statements`]: metric(mediaFileAllowedRestricted.statements, false),
		[`${MEDIA_FILE_ALLOWED_RESTRICTED_CASE} ms`]: metric(mediaFileAllowedRestricted.ms, false),
		[`${ROUTE_ACCESS_SEASON_CASE} statements`]: metric(routeAccessSeason.statements, false),
		[`${ROUTE_ACCESS_SEASON_CASE} ms`]: metric(routeAccessSeason.ms, false),
		[`${PLAYLIST_PAGE_CASE} statements`]: metric(playlistPage.statements, false),
		[`${PLAYLIST_PAGE_CASE} ms`]: metric(playlistPage.ms, false),
		[`${DEFAULT_LIST_PAGE_CASE} statements`]: metric(defaultListPage.statements, false),
		[`${DEFAULT_LIST_PAGE_CASE} ms`]: metric(defaultListPage.ms, false),
		[`${SYNC_WATCHED_HISTORY_CASE} statements`]: metric(syncWatchedHistory.statements, false),
		[`${SYNC_WATCHED_HISTORY_CASE} ms`]: metric(syncWatchedHistory.ms, false),
	};
}

/** The gated cases' statement counts and timings, with the presence checks the task has always made. */
function operationMetrics(results: OperationResult[]) {
	const preExtraction = results.find((result) => result.name === PRE_EXTRACTION_CASE);
	if (!preExtraction) throw new Error("[query-count] pre-extraction case did not run");
	const findIdByFilePath = results.find((result) => result.name === FIND_ID_BY_FILE_PATH_CASE);
	const resolveLocalTV = results.find((result) => result.name === RESOLVE_LOCAL_TV_CASE);
	const createSeasonEpisode = results.find((result) => result.name === CREATE_SEASON_EPISODE_CASE);
	if (!(findIdByFilePath && resolveLocalTV && createSeasonEpisode)) throw new Error("[query-count] ingest probe case did not run");
	const bulkMarkWatched = results.find((result) => result.name === BULK_MARK_WATCHED_CASE);
	if (!bulkMarkWatched) throw new Error("[query-count] bulk mark-watched case did not run");
	const terminalEvent = results.find((result) => result.name === TERMINAL_EVENT_CASE);
	if (!terminalEvent) throw new Error("[query-count] terminal-event case did not run");
	const genreProcess = results.find((result) => result.name === GENRE_PROCESS_CASE);
	const collectionProcess = results.find((result) => result.name === COLLECTION_PROCESS_CASE);
	if (!(genreProcess && collectionProcess)) throw new Error("[query-count] provider-sync case did not run");
	const updateAndRead = results.find((result) => result.name === UPDATE_AND_READ_CASE);
	const flagMissingTranslation = results.find((result) => result.name === FLAG_MISSING_TRANSLATION_CASE);
	const rematchProviderMetadata = results.find((result) => result.name === REMATCH_PROVIDER_METADATA_CASE);
	if (!(updateAndRead && flagMissingTranslation && rematchProviderMetadata))
		throw new Error("[query-count] metadata-write case did not run");
	const apiKeyAuth = results.find((result) => result.name === API_KEY_AUTH_CASE);
	if (!apiKeyAuth) throw new Error("[query-count] api-key auth case did not run");
	const downloadShared = results.find((result) => result.name === DOWNLOAD_PREPARE_SHARED_CASE);
	const downloadFresh = results.find((result) => result.name === DOWNLOAD_PREPARE_FRESH_CASE);
	const downloadSeason = results.find((result) => result.name === DOWNLOAD_QUEUE_SEASON_CASE);
	if (!(downloadShared && downloadFresh && downloadSeason)) throw new Error("[query-count] download prepare case did not run");
	const detailsView = results.find((result) => result.name === DETAILS_VIEW_CASE);
	if (!detailsView) throw new Error("[query-count] details view case did not run");
	const explicitFields = results.find((result) => result.name === EXPLICIT_FIELDS_CASE);
	if (!explicitFields) throw new Error("[query-count] explicit fields case did not run");
	const metadataFacets = results.find((result) => result.name === METADATA_FACETS_CASE);
	const catalogFilterOptions = results.find((result) => result.name === CATALOG_FILTER_OPTIONS_CASE);
	if (!(metadataFacets && catalogFilterOptions)) throw new Error("[query-count] facet/filter-options case did not run");
	const workerClaimBlocked = findCase(results, WORKER_CLAIM_BLOCKED_CASE);
	const workerPollProbe = findCase(results, WORKER_POLL_PROBE_CASE);
	const pluginStorageSet = results.find((result) => result.name === PLUGIN_STORAGE_SET_CASE);
	const pluginStorageUpdate = results.find((result) => result.name === PLUGIN_STORAGE_UPDATE_CASE);
	if (!(pluginStorageSet && pluginStorageUpdate)) throw new Error("[query-count] plugin storage case did not run");

	return {
		[`${PRE_EXTRACTION_CASE} statements`]: metric(preExtraction.statements, false),
		[`${PRE_EXTRACTION_CASE} ms`]: metric(preExtraction.ms, false),
		[`${FIND_ID_BY_FILE_PATH_CASE} statements`]: metric(findIdByFilePath.statements, false),
		[`${FIND_ID_BY_FILE_PATH_CASE} ms`]: metric(findIdByFilePath.ms, false),
		[`${RESOLVE_LOCAL_TV_CASE} statements`]: metric(resolveLocalTV.statements, false),
		[`${RESOLVE_LOCAL_TV_CASE} ms`]: metric(resolveLocalTV.ms, false),
		[`${CREATE_SEASON_EPISODE_CASE} statements`]: metric(createSeasonEpisode.statements, false),
		[`${CREATE_SEASON_EPISODE_CASE} ms`]: metric(createSeasonEpisode.ms, false),
		[`${BULK_MARK_WATCHED_CASE} statements`]: metric(bulkMarkWatched.statements, false),
		[`${BULK_MARK_WATCHED_CASE} ms`]: metric(bulkMarkWatched.ms, false),
		[`${TERMINAL_EVENT_CASE} statements`]: metric(terminalEvent.statements, false),
		[`${TERMINAL_EVENT_CASE} ms`]: metric(terminalEvent.ms, false),
		[`${GENRE_PROCESS_CASE} statements`]: metric(genreProcess.statements, false),
		[`${GENRE_PROCESS_CASE} ms`]: metric(genreProcess.ms, false),
		[`${COLLECTION_PROCESS_CASE} statements`]: metric(collectionProcess.statements, false),
		[`${COLLECTION_PROCESS_CASE} ms`]: metric(collectionProcess.ms, false),
		[`${UPDATE_AND_READ_CASE} statements`]: metric(updateAndRead.statements, false),
		[`${UPDATE_AND_READ_CASE} ms`]: metric(updateAndRead.ms, false),
		[`${FLAG_MISSING_TRANSLATION_CASE} statements`]: metric(flagMissingTranslation.statements, false),
		[`${FLAG_MISSING_TRANSLATION_CASE} ms`]: metric(flagMissingTranslation.ms, false),
		[`${REMATCH_PROVIDER_METADATA_CASE} statements`]: metric(rematchProviderMetadata.statements, false),
		[`${REMATCH_PROVIDER_METADATA_CASE} ms`]: metric(rematchProviderMetadata.ms, false),
		[`${API_KEY_AUTH_CASE} statements`]: metric(apiKeyAuth.statements, false),
		[`${API_KEY_AUTH_CASE} ms`]: metric(apiKeyAuth.ms, false),
		[`${DOWNLOAD_PREPARE_SHARED_CASE} statements`]: metric(downloadShared.statements, false),
		[`${DOWNLOAD_PREPARE_FRESH_CASE} statements`]: metric(downloadFresh.statements, false),
		[`${DOWNLOAD_QUEUE_SEASON_CASE} statements`]: metric(downloadSeason.statements, false),
		[`${DOWNLOAD_QUEUE_SEASON_CASE} ms`]: metric(downloadSeason.ms, false),
		...narrowConsumerMetrics(results),
		[`${DETAILS_VIEW_CASE} statements`]: metric(detailsView.statements, false),
		[`${DETAILS_VIEW_CASE} ms`]: metric(detailsView.ms, false),
		[`${EXPLICIT_FIELDS_CASE} statements`]: metric(explicitFields.statements, false),
		[`${EXPLICIT_FIELDS_CASE} ms`]: metric(explicitFields.ms, false),
		[`${METADATA_FACETS_CASE} statements`]: metric(metadataFacets.statements, false),
		[`${METADATA_FACETS_CASE} ms`]: metric(metadataFacets.ms, false),
		[`${CATALOG_FILTER_OPTIONS_CASE} statements`]: metric(catalogFilterOptions.statements, false),
		[`${CATALOG_FILTER_OPTIONS_CASE} ms`]: metric(catalogFilterOptions.ms, false),
		[`${WORKER_CLAIM_BLOCKED_CASE} statements`]: metric(workerClaimBlocked.statements, false),
		[`${WORKER_CLAIM_BLOCKED_CASE} ms`]: metric(workerClaimBlocked.ms, false),
		[`${WORKER_POLL_PROBE_CASE} statements`]: metric(workerPollProbe.statements, false),
		[`${WORKER_POLL_PROBE_CASE} ms`]: metric(workerPollProbe.ms, false),
		[`${PLUGIN_STORAGE_SET_CASE} statements`]: metric(pluginStorageSet.statements, false),
		[`${PLUGIN_STORAGE_SET_CASE} ms`]: metric(pluginStorageSet.ms, false),
		[`${PLUGIN_STORAGE_UPDATE_CASE} statements`]: metric(pluginStorageUpdate.statements, false),
		[`${PLUGIN_STORAGE_UPDATE_CASE} ms`]: metric(pluginStorageUpdate.ms, false),
	};
}

const args = suiteArgs();

task("query-count: statement counts per operation", async () => {
	console.log(`[query-count] migrating and seeding ${args.rows} rows...`);
	databaseFactory.migrate();
	seedCatalog(databaseFactory.sqlite, {
		rows: args.rows,
		profile: { id: PROFILE_ID },
		repositoryExtras: true,
		history: { profileId: PROFILE_ID, everyNth: 3, duration: 3000 },
		embeddedSubtitleFiles: 30,
		progress: true,
		series: { shows: 1, seasons: 2, episodesPerSeason: 10 },
		analyze: true,
	});

	// The auth case's key, owned by the seeded profile user; only its hash is stored, as in production.
	const seededAt = Math.floor(Date.now() / 1000);
	databaseFactory.sqlite
		.prepare(
			"INSERT INTO api_keys (id, name, key_hash, key_prefix, scope, created_by, expires_at, last_used_at, created_at, updated_at) VALUES ('bench-api-key', 'Bench', ?, ?, 'full', ?, NULL, NULL, ?, ?)",
		)
		.run(createHash("sha256").update(API_KEY_RAW).digest("hex"), API_KEY_RAW.slice(0, 12), API_KEY_OWNER_ID, seededAt, seededAt);
	// A restricted profile for the ceiling read cases: the seeded profile-1 stays unrestricted.
	databaseFactory.sqlite
		.prepare("INSERT INTO profile_policies (id, name, description, rules, created_at, updated_at) VALUES (?, 'Bench Kids', NULL, ?, ?, ?)")
		.run(
			PROFILE_KIDS_POLICY_ID,
			JSON.stringify({ "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": true }),
			seededAt,
			seededAt,
		);
	databaseFactory.sqlite
		.prepare("INSERT INTO profiles (id, userId, name, policy_id, created_at, updated_at) VALUES (?, ?, 'Kids', ?, ?, ?)")
		.run(PROFILE_KIDS_ID, API_KEY_OWNER_ID, PROFILE_KIDS_POLICY_ID, seededAt, seededAt);

	const sidecar = createSidecarFixture();
	const cases = [
		// Similar-pages runs first: the provider-sync repository cases write links for MOVIE_ID.
		...similarTitlesCases(),
		...repositoryOperationCases(),
		...apiKeyAuthCases(),
		...playbackOperationCases(sidecar),
		...playlistPageCases(),
		...detailsViewCases(),
		...downloadOperationCases(),
		...narrowConsumerCases(),
		...workerClaimCases(),
		// Plugin storage writes last: they write plugin rows, clear of every seeded case.
		...pluginStorageCases(),
	];

	const results: OperationResult[] = [];
	for (const operationCase of cases) {
		results.push(await measureOperation(operationCase));
	}

	printOperationTable(results);
	const failing = reportBudget(results);

	return {
		ok: failing.length === 0,
		data: { operations: results.length, overBudget: failing.length, rows: args.rows, metrics: operationMetrics(results) },
	};
});
