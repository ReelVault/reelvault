/**
 * Query-plan audit.
 *
 * Boots an isolated, migrated and seeded database and runs `EXPLAIN QUERY PLAN`
 * over the SQL shapes the hot repositories emit. The goal is not timing but
 * structure: flag `TEMP B-TREE` (an ORDER BY that no index can serve),
 * full-table `SCAN`s, and a broad index walk for a rare-value filter when a
 * partial index should have served it. These are the failure modes that grow
 * with catalog size.
 *
 * Usage:
 *   bun run scripts/benchmark.script.ts query-plan [--rows 5000] [--strict]
 *
 * `--strict` exits non-zero when a query is flagged. Some cases are accepted:
 * two `knownStructural` sorts use a computed expression (year+genre browse and
 * the similar-titles score) where no index can serve the ORDER BY and both
 * consumers are cached, and the rare budget sort is a `knownTradeoff` — an index
 * there costs every catalog insert more than it saves. Accepted cases are
 * printed but do not fail the gate, so a new flag is always a regression.
 * Plans are machine/SQLite-version specific — compare runs from the same box.
 */

import type { MediaFileFilters } from "@reelvault/sdk/common";
import { metric, printTable, suiteArgs, task } from "benchkit";

import type { DatabaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildOrderBy, buildWhereConditions, resolveSortOrder } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { applySorting, withTiebreaker } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { mediaFileQueryMap } from "@/repositories/media/media-files.utils";
import { isRecord } from "@/utils/types/type.utils";

import { benchDb } from "./lib/db.fixture";
import { deepestAcceptedOffset } from "./lib/pagination.fixture";
import { seedCatalog } from "./lib/seed.utils";

/** The ORDER BY terms the metadata repository emits: the stored folded-key columns. */
const TITLE_KEY = "title_key";
const SORT_TITLE_KEY = "sort_title_key";

export const meta = { description: "EXPLAIN QUERY PLAN audit (flags TEMP B-TREE sorts and full table scans)" };

/** Pending worker jobs seeded so the claim query has a realistic backlog to scan. */
const WORKER_ROWS = 10_000;

/** The bench's connection, used to render real query-builder statements to SQL. */
type BenchClient = ReturnType<DatabaseFactory["getClient"]>;

/** A Drizzle statement rendered to the SQL and bind values SQLite actually receives. */
interface BuiltQuery {
	toSQL(): { sql: string; params: unknown[] };
}

interface QueryCaseOptions {
	name: string;
	/** Flag is expected and accepted (computed sort, cached consumer) — does not fail --strict. */
	knownStructural?: boolean;
	/** Unindexed on purpose: the write cost outweighs the rare read — does not fail --strict. */
	knownTradeoff?: boolean;
	/** The plan must search this index, not just avoid a temp B-tree. */
	requireIndex?: string;
	/** The required index must be range-searched, not scanned to serve the ORDER BY. */
	requireSearch?: boolean;
	/**
	 * The plan must not walk a broad index to satisfy a low-selectivity filter.
	 * A partial index scan of the matching index is the intended shape; any
	 * other `SCAN ... USING INDEX` is flagged as `index-walk`.
	 */
	rejectIndexWalk?: boolean;
}

/**
 * A hand-written statement, or SQL built from the production query builders at
 * run time. A hand-written copy can pin a plan production never sends; the
 * built form cannot.
 */
type QueryCase = QueryCaseOptions &
	({ sql: string; params?: ReadonlyArray<string | number> } | { build: (client: BenchClient) => BuiltQuery });

interface PlanRow {
	detail: string;
}

interface PlanResult {
	name: string;
	detail: string;
	flags: string[];
	accepted: boolean;
}

/** The movies default page must read the composite index instead of sorting the whole table. */
const MOVIES_DEFAULT_PAGE_CASE: QueryCase = {
	name: "movies default page (index-hardening)",
	requireIndex: "movies_created_id_idx",
	sql: "SELECT id, metadata_id FROM movies ORDER BY created_at DESC, id DESC LIMIT 24 OFFSET 0",
};

/** A plan line is a full table scan when it says `SCAN <table>` with no index. */
function planFlags(rows: readonly PlanRow[], requiredIndex?: string, rejectIndexWalk = false, requireSearch = false): string[] {
	const flags = new Set<string>();
	let usesRequiredIndex = false;
	let usesRequiredSearch = false;
	for (const row of rows) {
		const detail = row.detail.trim();
		const usesRequired = requiredIndex !== undefined && detail.includes(`INDEX ${requiredIndex}`);
		if (usesRequired) usesRequiredIndex = true;
		if (usesRequired && detail.startsWith("SEARCH ")) usesRequiredSearch = true;
		if (detail.includes("TEMP B-TREE")) flags.add("temp-b-tree");
		// `SCAN (subquery-N)` is a co-routine/materialized subquery, not a base-table
		// scan; only `SCAN <table>` with no index is a real full scan.
		else if (detail.startsWith("SCAN ") && !detail.includes("USING") && !detail.includes("VIRTUAL") && !detail.includes("("))
			flags.add("full-scan");
		// A rare-value filter served by a broad index walks every row before the
		// LIMIT. The matching partial index is allowed to scan (it only holds the
		// rare rows); any other index walk is the regression this flag catches.
		else if (rejectIndexWalk && detail.startsWith("SCAN ") && detail.includes("USING") && !usesRequired) flags.add("index-walk");
	}
	if (requiredIndex && !usesRequiredIndex) flags.add("missing-index");
	if (requireSearch && !usesRequiredSearch) flags.add("missing-search");

	return [...flags];
}

function buildCases(rows: number, now: number): QueryCase[] {
	// The deepest offset the HTTP route still accepts (9,984 at limit 24); a
	// larger OFFSET would measure a shape no admitted request can produce.
	const deepOffset = Math.min(Math.max(0, Math.floor(rows / 2)), deepestAcceptedOffset(24));
	const metadataColumns =
		"id, stable_key, title, original_title, overview, tagline, type, status, release_date, origin_country, budget, revenue, popularity, match_score, has_missing_translation, has_poster, rating_value, latest_media_created_at, runtime_seconds, cast_order, created_at, updated_at";
	const hasMedia = "EXISTS (SELECT 1 FROM media_files WHERE media_files.metadata_id = metadata.id)";
	const baseCases: QueryCase[] = [
		{
			name: "metadata browse (ORDER BY title, id)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE ${hasMedia} ORDER BY ${TITLE_KEY}, id LIMIT 24 OFFSET 0`,
		},
		{
			name: "metadata deep offset page (accepted ceiling)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE ${hasMedia} ORDER BY ${TITLE_KEY}, id LIMIT 24 OFFSET ${deepOffset}`,
		},
		{
			name: "metadata sort by popularity",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE ${hasMedia} ORDER BY popularity, id LIMIT 24`,
		},
		{
			name: "metadata sort by releaseDate",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE ${hasMedia} ORDER BY release_date, id LIMIT 24`,
		},
		{
			name: "metadata sort by updatedAt",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE ${hasMedia} ORDER BY updated_at, id LIMIT 24`,
		},
		{
			name: "metadata sort by sortTitle (COLLATE NOCASE)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE ${hasMedia} ORDER BY ${SORT_TITLE_KEY}, id LIMIT 24`,
		},
		{
			name: "metadata filtered (year + genre)",
			knownStructural: true,
			sql: `SELECT ${metadataColumns} FROM metadata WHERE release_date >= '2020-01-01' AND release_date <= '2023-12-31' AND EXISTS (SELECT 1 FROM metadata_genres WHERE metadata_genres.metadata_id = metadata.id AND metadata_genres.genre_id IN ('genre-1')) AND ${hasMedia} ORDER BY ${TITLE_KEY}, id LIMIT 24`,
		},
		{
			name: "metadata typed sortTitle browse (index-hardening)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND ${hasMedia} ORDER BY ${SORT_TITLE_KEY}, id LIMIT 24`,
		},
		{
			name: "metadata typed title browse (index-hardening)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND ${hasMedia} ORDER BY ${TITLE_KEY}, id LIMIT 24`,
		},
		{
			// A typed popularity sort seeks the type and sorts only the ties on id (the planner's
			// "LAST TERM OF ORDER BY" partial sort); without the (type, popularity) index it sorts
			// the whole type partition for every page.
			name: "metadata typed popularity browse (index-hardening)",
			knownStructural: true,
			requireIndex: "metadata_type_popularity_created_idx",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND ${hasMedia} ORDER BY popularity DESC, id DESC LIMIT 24`,
		},
		{
			name: "metadata typed newest browse (index-hardening)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND ${hasMedia} ORDER BY created_at DESC, id DESC LIMIT 24`,
		},
		{
			name: "metadata sort by budget (index-hardening)",
			knownTradeoff: true,
			sql: `SELECT ${metadataColumns} FROM metadata WHERE ${hasMedia} ORDER BY budget, id LIMIT 24`,
		},
		...buildListCases(),
		...buildAggregateCases(rows, now, hasMedia),
	];

	return [...baseCases, ...buildSearchCases(), ...buildFilterCases(rows, now, metadataColumns), ...buildMediaFileFilterCases()];
}

/** Ordinary list pages: entity defaults, admin reads and keyset pages. */
function buildListCases(): QueryCase[] {
	return [
		{
			name: "watchlist page (index-hardening)",
			sql: "SELECT id, metadata_id FROM watchlist WHERE profile_id = 'profile-1' ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "user ratings page (index-hardening)",
			sql: "SELECT id, metadata_id FROM user_ratings WHERE profile_id = 'profile-1' ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "episodes page (index-hardening)",
			sql: "SELECT id, episode_number FROM episodes ORDER BY episode_number, id LIMIT 50",
		},
		{
			name: "seasons page (index-hardening)",
			sql: "SELECT id, season_number FROM seasons ORDER BY season_number, id LIMIT 50",
		},
		{
			name: "people page (index-hardening)",
			sql: "SELECT id, name FROM people ORDER BY name, id LIMIT 50",
		},
		...buildEntitySortCases(),
		MOVIES_DEFAULT_PAGE_CASE,
		{
			name: "media-files admin page (index-hardening)",
			sql: "SELECT id, file_name FROM media_files ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "media markers page (index-hardening)",
			sql: "SELECT id, start_seconds FROM media_markers ORDER BY created_at, id LIMIT 50",
		},
		{
			name: "artifacts of one file by kind (index-hardening)",
			sql: "SELECT id FROM media_artifacts WHERE media_file_id = 'mf-meta-0000001' AND kind = 'trickplay' AND plugin_id = 'core'",
		},
		{
			name: "provider junction lookup by provider_id (index-hardening)",
			sql: "SELECT metadataId FROM metadata_providers WHERE provider_id = 'provider-1'",
		},
		{
			name: "media-files scanner keyset by library (index-hardening)",
			sql: "SELECT id, file_path FROM media_files WHERE library_id = 'lib-bench' AND id > 'mf-meta-0000100' ORDER BY id LIMIT 500",
		},
		{
			name: "downloads by media file (index-hardening)",
			sql: "SELECT id, status FROM downloads WHERE media_file_id = 'mf-meta-0000001' ORDER BY created_at DESC LIMIT 20",
		},
		{
			name: "watched-history sortBy createdAt (index-hardening)",
			sql: "SELECT id FROM watched_history WHERE profile_id = 'profile-1' ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "worker jobs by worker+status newest (index-hardening)",
			sql: "SELECT id, created_at FROM worker_jobs WHERE worker_id = 'media-file-analysis' AND status = 'completed' ORDER BY created_at DESC LIMIT 20",
		},
		{
			name: "subtitles by media file newest (index-hardening)",
			sql: "SELECT id FROM subtitles WHERE media_file_id = 'mf-meta-0000001' ORDER BY created_at ASC LIMIT 50",
		},
	];
}

/** Single-statement aggregates, scoring, joins and worker-queue shapes. */
function buildAggregateCases(rows: number, now: number, hasMedia: string): QueryCase[] {
	return [
		{
			name: "metadata count (browse filter)",
			sql: `SELECT count(*) FROM metadata WHERE ${hasMedia}`,
		},
		{
			name: "metadata detail by id",
			sql: "SELECT * FROM metadata WHERE id = ?",
			params: [`meta-${String(rows >> 1).padStart(7, "0")}`],
		},
		{
			name: "similar scoring (COUNT(*) OVER ())",
			knownStructural: true,
			sql: `SELECT m.id, (SELECT COUNT(*) * 30 FROM metadata_genres WHERE metadata_genres.metadata_id = m.id AND metadata_genres.genre_id IN ('genre-1')) + CASE WHEN m.type = 'movie' THEN 50 ELSE 0 END AS score, COUNT(*) OVER () AS total FROM metadata m WHERE m.id != ? AND m.type = 'movie' AND m.id IN (SELECT metadata_id FROM metadata_genres WHERE genre_id IN ('genre-1')) ORDER BY score DESC LIMIT 13 OFFSET 0`,
			params: ["meta-0000001"],
		},
		{
			name: "FTS5 metadata title search",
			sql: "SELECT m.id FROM metadata_fts f JOIN metadata m ON m.id = f.metadata_id WHERE metadata_fts MATCH 'star*' ORDER BY rank LIMIT 24",
		},
		{
			name: "watched-history page (joins + order)",
			sql: "SELECT watched_history.id FROM watched_history INNER JOIN media_files ON media_files.id = watched_history.media_file_id INNER JOIN metadata ON metadata.id = media_files.metadata_id LEFT JOIN episodes ON episodes.id = media_files.episode_id LEFT JOIN seasons ON seasons.id = episodes.season_id WHERE watched_history.profile_id = 'profile-1' ORDER BY watched_history.watched_at DESC, watched_history.id DESC LIMIT 50 OFFSET 0",
		},
		{
			name: "watched-history cursor page (watchedAt, id)",
			sql: "SELECT watched_history.id FROM watched_history WHERE watched_history.profile_id = 'profile-1' ORDER BY watched_history.watched_at DESC, watched_history.id DESC LIMIT 50",
		},
		{
			name: "watched-history count",
			sql: "SELECT count(*) FROM watched_history WHERE profile_id = 'profile-1'",
		},
		{
			name: "continue-watching (order by updatedAt)",
			sql: "SELECT playback_progress.id FROM playback_progress INNER JOIN media_files ON media_files.id = playback_progress.media_file_id WHERE playback_progress.profile_id = 'profile-1' ORDER BY playback_progress.updated_at DESC LIMIT 50",
		},
		{
			// Playback-context bundle anchors: the file by primary key, its root
			// metadata row and its episode by primary key, and its markers through
			// the file index (the statement also carries the media relation JSON
			// columns).
			name: "playback context bundle (file + markers, index-hardening)",
			sql: "SELECT media_files.id, metadata.id, episodes.id, (SELECT json_group_array(json_object('id', id, 'startSeconds', start_seconds)) FROM (SELECT media_markers.id AS id, media_markers.start_seconds AS start_seconds FROM media_markers WHERE media_markers.media_file_id = media_files.id ORDER BY media_markers.start_seconds)) AS markers FROM media_files LEFT JOIN metadata ON metadata.id = media_files.metadata_id LEFT JOIN episodes ON episodes.id = media_files.episode_id WHERE media_files.id = 'mf-1'",
		},
		{
			name: "worker claim candidates",
			sql: "SELECT id, worker_id, operation_id, depends_on_job_id, attempts, max_attempts, priority, run_at FROM worker_jobs WHERE worker_id = 'media-file-analysis' AND status = 'pending' AND run_at <= ? ORDER BY priority ASC, run_at ASC, created_at ASC LIMIT 20",
			params: [now],
		},
		{
			name: "worker running count",
			sql: "SELECT count(*) FROM worker_jobs WHERE worker_id = 'media-file-analysis' AND status = 'running'",
		},
		{
			// The poll's fast-path probe: one json_each-driven EXISTS per registered
			// worker, each a claim-index seek instead of a scan of the due backlog.
			name: "worker poll probe (json_each EXISTS, index-hardening)",
			requireIndex: "worker_jobs_claim_idx",
			requireSearch: true,
			sql: "SELECT je.value FROM json_each('[\"media-file-analysis\",\"library-scan\"]') AS je WHERE EXISTS (SELECT 1 FROM worker_jobs INDEXED BY worker_jobs_claim_idx WHERE worker_jobs.worker_id = je.value AND worker_jobs.status = 'pending' AND worker_jobs.run_at <= ?)",
			params: [now],
		},
		{
			name: "worker dedupe lookup (active keys)",
			sql: "SELECT id, operation_id FROM worker_jobs WHERE worker_id = 'media-file-analysis' AND dedupe_key IN ('d-1','d-2','d-3','d-4','d-5') AND status IN ('pending','running')",
		},
		{
			name: "worker recover expired leases",
			sql: "SELECT id, operation_id, attempts, max_attempts FROM worker_jobs WHERE worker_id = 'media-file-analysis' AND status = 'running' AND lease_until < ?",
			params: [now],
		},
		{
			name: "worker trim (completed, keep 100)",
			sql: "DELETE FROM worker_jobs WHERE id IN (SELECT id FROM worker_jobs WHERE worker_id = 'media-file-analysis' AND status = 'completed' AND operation_id IS NULL ORDER BY completed_at DESC, created_at DESC LIMIT -1 OFFSET 100)",
		},
		{
			// Trickplay coverage counts one EXISTS probe per file instead of joining
			// every artifact row and counting distinct files twice.
			name: "trickplay stats (exists conditional aggregate, index-hardening)",
			requireIndex: "media_artifacts_media_file_kind_idx",
			requireSearch: true,
			sql: "SELECT count(*), coalesce(sum(case when exists (select 1 from media_artifacts where media_artifacts.media_file_id = media_files.id and media_artifacts.kind = 'trickplay' and media_artifacts.plugin_id = 'core') then 1 else 0 end), 0) FROM media_files WHERE duration IS NOT NULL AND duration > 0",
		},
	];
}

/** Secondary entity sorts: every exposed sort appends the id tiebreaker, so each composite carries it. */
function buildEntitySortCases(): QueryCase[] {
	return [
		// Secondary entity sorts: every exposed sort appends the id tiebreaker,
		// so a single-column index leaves the last ORDER BY term to a temp B-tree.
		{
			name: "people sort by createdAt (index-hardening)",
			requireIndex: "people_created_id_idx",
			sql: "SELECT id, name FROM people ORDER BY created_at, id LIMIT 50",
		},
		{
			name: "people sort by updatedAt (index-hardening)",
			requireIndex: "people_updated_id_idx",
			sql: "SELECT id, name FROM people ORDER BY updated_at, id LIMIT 50",
		},
		{
			name: "episodes sort by title (index-hardening)",
			requireIndex: "episodes_title_id_idx",
			sql: "SELECT id, title FROM episodes ORDER BY title, id LIMIT 50",
		},
		{
			name: "episodes sort by airDate (index-hardening)",
			requireIndex: "episodes_air_date_id_idx",
			sql: "SELECT id, air_date FROM episodes ORDER BY air_date, id LIMIT 50",
		},
		{
			name: "episodes sort by createdAt (index-hardening)",
			requireIndex: "episodes_created_id_idx",
			sql: "SELECT id FROM episodes ORDER BY created_at, id LIMIT 50",
		},
		{
			name: "episodes sort by updatedAt (index-hardening)",
			requireIndex: "episodes_updated_id_idx",
			sql: "SELECT id FROM episodes ORDER BY updated_at, id LIMIT 50",
		},
		{
			name: "seasons sort by name (index-hardening)",
			requireIndex: "seasons_name_id_idx",
			sql: "SELECT id, name FROM seasons ORDER BY name, id LIMIT 50",
		},
		{
			name: "seasons sort by airDate (index-hardening)",
			requireIndex: "seasons_air_date_id_idx",
			sql: "SELECT id FROM seasons ORDER BY air_date, id LIMIT 50",
		},
		{
			name: "seasons sort by status (index-hardening)",
			requireIndex: "seasons_status_id_idx",
			sql: "SELECT id FROM seasons ORDER BY status, id LIMIT 50",
		},
		{
			name: "seasons sort by createdAt (index-hardening)",
			requireIndex: "seasons_created_id_idx",
			sql: "SELECT id FROM seasons ORDER BY created_at, id LIMIT 50",
		},
		{
			name: "seasons sort by updatedAt (index-hardening)",
			requireIndex: "seasons_updated_id_idx",
			sql: "SELECT id FROM seasons ORDER BY updated_at, id LIMIT 50",
		},
		{
			name: "movies sort by updatedAt (index-hardening)",
			requireIndex: "movies_updated_id_idx",
			sql: "SELECT id FROM movies ORDER BY updated_at, id LIMIT 50",
		},
		{
			// Name is unique, so its unique index already yields the whole
			// (name, id) order; only the timestamp sorts need new composites.
			name: "genres sort by createdAt (index-hardening)",
			requireIndex: "genres_created_id_idx",
			sql: "SELECT id, name FROM genres ORDER BY created_at, id LIMIT 50",
		},
		{
			name: "genres sort by updatedAt (index-hardening)",
			requireIndex: "genres_updated_id_idx",
			sql: "SELECT id, name FROM genres ORDER BY updated_at, id LIMIT 50",
		},
		{
			name: "keywords sort by createdAt (index-hardening)",
			requireIndex: "keywords_created_id_idx",
			sql: "SELECT id, name FROM keywords ORDER BY created_at, id LIMIT 50",
		},
		{
			name: "keywords sort by updatedAt (index-hardening)",
			requireIndex: "keywords_updated_id_idx",
			sql: "SELECT id, name FROM keywords ORDER BY updated_at, id LIMIT 50",
		},
		{
			name: "companies sort by createdAt (index-hardening)",
			requireIndex: "companies_created_id_idx",
			sql: "SELECT id, name FROM companies ORDER BY created_at, id LIMIT 50",
		},
		{
			name: "companies sort by updatedAt (index-hardening)",
			requireIndex: "companies_updated_id_idx",
			sql: "SELECT id, name FROM companies ORDER BY updated_at, id LIMIT 50",
		},
		{
			// The page always computes `count(*) OVER ()` after the minItems
			// EXISTS probe, so SQLite materialises the qualifying collections
			// and sorts them; no index can serve this ORDER BY. The table is
			// tiny (one row per shelf) and `name` already rides its unique
			// index, so a composite would be write cost for an unused index.
			name: "collections sort by createdAt (computed total)",
			knownStructural: true,
			sql: "SELECT id, name, count(*) OVER () AS total FROM collections WHERE EXISTS (SELECT 1 FROM metadata_collections WHERE metadata_collections.collection_id = collections.id LIMIT 1 OFFSET 0) ORDER BY created_at, id LIMIT 50",
		},
		{
			name: "collections sort by updatedAt (computed total)",
			knownStructural: true,
			sql: "SELECT id, name, count(*) OVER () AS total FROM collections WHERE EXISTS (SELECT 1 FROM metadata_collections WHERE metadata_collections.collection_id = collections.id LIMIT 1 OFFSET 0) ORDER BY updated_at, id LIMIT 50",
		},
	];
}

/** Profile-scoped `q` filters: FTS5 candidates, never a LIKE scan of the catalog. */
function buildSearchCases(): QueryCase[] {
	return [
		{
			name: "watchlist q (FTS5 candidates)",
			sql: `SELECT id, metadata_id FROM watchlist WHERE profile_id = 'profile-1' AND EXISTS (SELECT 1 FROM metadata WHERE metadata.id = watchlist.metadata_id AND (metadata.id IN (SELECT metadata_id FROM metadata_fts WHERE metadata_fts MATCH '"star"*') OR metadata.id = 'star')) ORDER BY created_at DESC, id DESC LIMIT 50`,
		},
		{
			// Membership is a filter over the profile's rows, so SQLite sorts the
			// matching page instead of serving it from the order index.
			name: "watched-history q (FTS5 candidates)",
			knownStructural: true,
			sql: `SELECT watched_history.id FROM watched_history INNER JOIN media_files ON media_files.id = watched_history.media_file_id INNER JOIN metadata ON metadata.id = media_files.metadata_id WHERE watched_history.profile_id = 'profile-1' AND watched_history.media_file_id IN (SELECT media_files.id FROM media_files INNER JOIN metadata ON metadata.id = media_files.metadata_id WHERE (metadata.id IN (SELECT metadata_id FROM metadata_fts WHERE metadata_fts MATCH '"star"*') OR metadata.id = 'star')) ORDER BY watched_history.watched_at DESC, watched_history.id DESC LIMIT 50 OFFSET 0`,
		},
	];
}

/** 1.4.0 filters/sorts: SQL shapes mirror the metadata and media-file query maps,
 * including the profile-scoped EXISTS probes and LOWER() codec/alias matching.
 * The seeder supplies the denormalized columns and stream rows.
 *
 * `lastWatchedAt` has no case: it is profile-scoped and is not an exposed server
 * sort (the route schema rejects it), so no catalog plan should ever serve it. */
function buildFilterCases(rows: number, now: number, metadataColumns: string): QueryCase[] {
	return [
		{
			name: "1.4.0 metadata decade filter (release_date, title, id)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE release_date >= '2020-01-01' AND release_date <= '2029-12-31' ORDER BY release_date, title, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata typed decade filter",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND release_date >= '2020-01-01' AND release_date <= '2029-12-31' ORDER BY release_date, title, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata added-date filter (latest_media_created_at)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE latest_media_created_at >= ? AND latest_media_created_at <= ? ORDER BY ${TITLE_KEY}, id LIMIT 24`,
			params: [now - 3600, now + rows + 3600],
		},
		{
			// The reader adds the type domain to this sort so the partial
			// (latest_media_created_at, id) index can serve both ORDER BY terms.
			name: "1.4.0 metadata recentlyAdded sort (index-hardening)",
			requireIndex: "metadata_latest_media_id_type_idx",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type IN ('movie', 'tv_show') ORDER BY latest_media_created_at DESC, id DESC LIMIT 24`,
		},
		{
			name: "1.4.0 metadata typed added-date filter",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND latest_media_created_at >= ? AND latest_media_created_at <= ? ORDER BY ${TITLE_KEY}, id LIMIT 24`,
			params: [now - 3600, now + rows + 3600],
		},
		{
			name: "1.4.0 metadata hasPoster filter",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE has_poster = 1 ORDER BY ${TITLE_KEY}, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata typed hasPoster filter",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND has_poster = 1 ORDER BY ${TITLE_KEY}, id LIMIT 24`,
		},
		{
			// Letter browse seeks the stored folded-key range in sortTitle order;
			// the old COLLATE NOCASE LIKE expression had no index to seek.
			name: "metadata startsWith letter filter (index-hardening)",
			requireIndex: "metadata_sort_title_nocase_id_idx",
			requireSearch: true,
			sql: `SELECT ${metadataColumns} FROM metadata WHERE sort_title_key >= ? AND sort_title_key < ? ORDER BY ${SORT_TITLE_KEY}, id LIMIT 24`,
			params: ["l", "m"],
		},
		{
			// status and originCountry are exposed equality filters. Their
			// composite seeks the value and walks the default title order.
			name: "1.4.0 metadata status filter (index-hardening)",
			requireIndex: "metadata_status_title_id_idx",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE status = 'released' ORDER BY ${TITLE_KEY}, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata origin-country filter (index-hardening)",
			requireIndex: "metadata_origin_country_title_id_idx",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE origin_country = 'US' ORDER BY ${TITLE_KEY}, id LIMIT 24`,
		},
		{
			// Runtime is the maintained MAX(duration) column, so both sorts walk
			// (runtime_seconds, id) instead of scanning the catalog and sorting.
			name: "1.4.0 metadata sort by runtime (index-hardening)",
			requireIndex: "metadata_runtime_seconds_id_idx",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE EXISTS (SELECT 1 FROM media_files WHERE media_files.metadata_id = metadata.id) ORDER BY runtime_seconds, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata typed sort by runtime (index-hardening)",
			requireIndex: "metadata_type_runtime_seconds_id_idx",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND EXISTS (SELECT 1 FROM media_files WHERE media_files.metadata_id = metadata.id) ORDER BY runtime_seconds, id LIMIT 24`,
		},
		{
			// castOrder is the maintained MIN(sort_order) sentinel column.
			name: "1.4.0 metadata sort by castOrder (index-hardening)",
			requireIndex: "metadata_cast_order_id_idx",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE EXISTS (SELECT 1 FROM media_files WHERE media_files.metadata_id = metadata.id) ORDER BY cast_order, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata typed sort by castOrder (index-hardening)",
			requireIndex: "metadata_type_cast_order_id_idx",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND EXISTS (SELECT 1 FROM media_files WHERE media_files.metadata_id = metadata.id) ORDER BY cast_order, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata provider rating range + sort",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE rating_value >= 7 ORDER BY rating_value DESC, id DESC LIMIT 24`,
		},
		{
			name: "1.4.0 metadata typed provider rating range + sort",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND rating_value >= 7 ORDER BY rating_value DESC, id DESC LIMIT 24`,
		},
		{
			// Discover cold-start fallback orders by the stored canonical rating
			// instead of re-windowing every rating row; no index serves the
			// three-term ORDER BY, so the bounded metadata scan + sort stays.
			name: "discover fallback candidates (stored rating sort)",
			knownStructural: true,
			sql: `SELECT id, type, popularity, release_date, created_at, latest_media_created_at, rating_value FROM metadata WHERE latest_media_created_at IS NOT NULL AND id NOT IN (SELECT value FROM json_each('[]')) AND type = 'movie' ORDER BY rating_value DESC, popularity DESC, latest_media_created_at DESC LIMIT 100`,
		},
		{
			name: "1.4.0 metadata min-duration EXISTS probe",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE EXISTS (SELECT 1 FROM media_files WHERE media_files.metadata_id = metadata.id AND media_files.duration >= 3600) ORDER BY ${TITLE_KEY}, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata library EXISTS probe",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE EXISTS (SELECT 1 FROM media_files WHERE media_files.metadata_id = metadata.id AND media_files.library_id = 'lib-bench') ORDER BY ${TITLE_KEY}, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata watched-status EXISTS probe",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE EXISTS (SELECT 1 FROM media_files INNER JOIN playback_progress ON playback_progress.media_file_id = media_files.id WHERE media_files.metadata_id = metadata.id AND playback_progress.profile_id = 'profile-1' AND playback_progress.completed = 1) ORDER BY ${TITLE_KEY}, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata liked-rating EXISTS probe",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE EXISTS (SELECT 1 FROM user_ratings WHERE user_ratings.metadata_id = metadata.id AND user_ratings.profile_id = 'profile-1' AND user_ratings.rating > 0) ORDER BY ${TITLE_KEY}, id LIMIT 24`,
		},
		{
			// genreMode=all: one primary-key EXISTS per requested genre, ANDed so
			// SQLite stops at the first missing genre instead of grouping per title.
			name: "metadata genreMode=all AND-of-EXISTS probes (index-hardening)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE EXISTS (SELECT 1 FROM metadata_genres WHERE metadata_genres.metadata_id = metadata.id AND metadata_genres.genre_id = 'genre-1') AND EXISTS (SELECT 1 FROM metadata_genres WHERE metadata_genres.metadata_id = metadata.id AND metadata_genres.genre_id = 'genre-2') AND EXISTS (SELECT 1 FROM metadata_genres WHERE metadata_genres.metadata_id = metadata.id AND metadata_genres.genre_id = 'genre-3') AND EXISTS (SELECT 1 FROM media_files WHERE media_files.metadata_id = metadata.id) ORDER BY ${TITLE_KEY}, id LIMIT 24`,
		},
	];
}

/**
 * The production media-file page statement: `mediaFileQueryMap` parsed by the
 * same where/order/tiebreaker pipeline `findPageWithQueryMap` and
 * `findOffsetPage` run, so the plan audited here is the plan the repository
 * sends. `MediaFileFilters` values are request-driven, exactly as on the route.
 */
function mediaFilePage(client: BenchClient, filters: MediaFileFilters) {
	const where = buildWhereConditions(filters, mediaFileQueryMap.filters);
	const orderBy = buildOrderBy(undefined, mediaFileQueryMap.orderBy, mediaFileQueryMap.defaults);
	const tiebreakerOrder = resolveSortOrder(undefined, mediaFileQueryMap.defaults);
	const ordered = orderBy
		? withTiebreaker(orderBy, schema.mediaFiles.id, tiebreakerOrder)
		: applySorting(schema.mediaFiles.id, tiebreakerOrder);

	return client
		.select({ id: schema.mediaFiles.id, fileName: schema.mediaFiles.fileName })
		.from(schema.mediaFiles)
		.where(where)
		.orderBy(ordered)
		.limit(50);
}

/** Media-file filter shapes, including the rare-value partial-index pages. */
function buildMediaFileFilterCases(): QueryCase[] {
	return [
		{
			name: "1.4.0 media files sorted by duration within metadata",
			sql: "SELECT id, file_name FROM media_files WHERE metadata_id = 'meta-0000001' ORDER BY duration, id LIMIT 50",
		},
		{
			name: "1.4.0 media files duration range",
			sql: "SELECT id, file_name FROM media_files WHERE duration >= 3600 ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "1.4.0 media files bitrate range",
			sql: "SELECT id, file_name FROM media_files WHERE bit_rate >= 5000000 ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			// enabled=1 is the common value: the broad (created_at, id) index is
			// the right plan and a partial twin would only duplicate it.
			name: "1.4.0 media files enabled filter (real builder, common value)",
			build: (client) => mediaFilePage(client, { isEnabled: true }),
		},
		{
			// default=1 is a small subset; without the partial index the page
			// walks the whole created_at index before the LIMIT.
			name: "1.4.0 media files default filter (real builder, index-hardening)",
			requireIndex: "media_files_default_created_idx",
			rejectIndexWalk: true,
			build: (client) => mediaFilePage(client, { isDefault: true }),
		},
		{
			// disabled=0 is rare; a broad index walk visits nearly every file.
			name: "1.4.0 media files disabled filter (real builder, index-hardening)",
			requireIndex: "media_files_disabled_created_idx",
			rejectIndexWalk: true,
			build: (client) => mediaFilePage(client, { isEnabled: false }),
		},
		{
			name: "1.4.0 media files container filter",
			sql: "SELECT id, file_name FROM media_files WHERE format_name LIKE '%matroska%' ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "1.4.0 media files by metadata and library",
			sql: "SELECT id, file_name FROM media_files WHERE metadata_id = 'meta-0000001' AND library_id = 'lib-bench' ORDER BY id LIMIT 50",
		},
		{
			// sortBy=resolution orders by the maintained height column + id;
			// the old correlated-subquery shape scanned the table and temp-sorted.
			name: "1.4.0 media files sort by resolution (index-hardening)",
			requireIndex: "media_files_default_video_height_id_idx",
			sql: "SELECT id FROM media_files ORDER BY default_video_height ASC, id ASC LIMIT 50",
		},
		{
			name: "1.4.0 media files resolution EXISTS probe",
			sql: "SELECT id FROM media_files WHERE EXISTS (SELECT 1 FROM media_file_video_streams WHERE media_file_video_streams.media_file_id = media_files.id AND media_file_video_streams.height >= 1080 AND media_file_video_streams.height < 1440) ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "1.4.0 media files video codec EXISTS probe",
			sql: "SELECT id FROM media_files WHERE EXISTS (SELECT 1 FROM media_file_video_streams WHERE media_file_video_streams.media_file_id = media_files.id AND LOWER(media_file_video_streams.codec_name) = 'h264') ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "1.4.0 media files HDR EXISTS probe",
			sql: "SELECT id FROM media_files WHERE EXISTS (SELECT 1 FROM media_file_video_streams WHERE media_file_video_streams.media_file_id = media_files.id AND LOWER(media_file_video_streams.color_transfer) = 'smpte2084') ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "1.4.0 media files audio codec EXISTS probe",
			sql: "SELECT id FROM media_files WHERE EXISTS (SELECT 1 FROM media_file_audio_streams WHERE media_file_audio_streams.media_file_id = media_files.id AND LOWER(media_file_audio_streams.codec_name) = 'aac') ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "1.4.0 media files audio language EXISTS probe",
			sql: "SELECT id FROM media_files WHERE EXISTS (SELECT 1 FROM media_file_audio_streams WHERE media_file_audio_streams.media_file_id = media_files.id AND LOWER(media_file_audio_streams.language) = 'eng') ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "1.4.0 media files subtitle language EXISTS probe",
			sql: "SELECT id FROM media_files WHERE EXISTS (SELECT 1 FROM subtitles WHERE subtitles.media_file_id = media_files.id AND LOWER(subtitles.language) = 'eng') ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			// The scanner's per-file existence probe: filters only by path, so
			// neither partial path unique index applies.
			name: "media-files lookup by file path (index-hardening)",
			requireIndex: "media_files_file_path_idx",
			sql: "SELECT * FROM media_files WHERE file_path = ? LIMIT 1",
			params: ["/media/m-1.mkv"],
		},
		{
			// The scanner's per-file identity probe, split into its two indexed arms.
			name: "1.4.0 metadata title identity arm (index-hardening)",
			requireIndex: "metadata_unique",
			sql: "SELECT id, title, release_date, stable_key FROM metadata WHERE type = 'movie' AND title = 'Benchmark Title 1' LIMIT 1",
		},
		{
			name: "1.4.0 metadata original-title identity arm (index-hardening)",
			requireIndex: "metadata_type_original_title_idx",
			sql: "SELECT id, title, release_date, stable_key FROM metadata WHERE type = 'movie' AND original_title = 'Benchmark Title 1' LIMIT 1",
		},
		{
			// The calendar unions two differently keyed sources and sorts the union;
			// the episode branch must seek the air-date range instead of walking
			// every episode of every show.
			name: "1.4.0 upcoming calendar episode branch (index-hardening)",
			knownStructural: true,
			requireIndex: "episodes_air_date_id_idx",
			sql: `WITH candidates AS (
				SELECT m.id AS id, 'movie' AS type, substr(m.release_date, 1, 10) AS airDate
				FROM metadata m INNER JOIN movies ON movies.metadata_id = m.id
				WHERE m.type = 'movie' AND m.release_date >= '2026-12-01' AND m.release_date < '2027-01-01'
				UNION ALL
				SELECT e.id AS id, 'episode' AS type, substr(e.air_date, 1, 10) AS airDate
				FROM episodes e INNER JOIN seasons ON seasons.id = e.season_id INNER JOIN metadata m ON m.id = seasons.metadata_id
				WHERE m.type = 'tv_show' AND e.air_date IS NOT NULL AND e.air_date >= '2026-12-01' AND e.air_date < '2027-01-01'
			) SELECT c.*, count(*) OVER () AS total FROM candidates c ORDER BY c.airDate ASC, c.id ASC LIMIT 24 OFFSET 0`,
		},
	];
}

const args = suiteArgs();

const database = benchDb({
	label: "plan",
	rows: args.rows,
	analyze: true,
	seed: (db) => {
		const seedNow = seedCatalog(db, {
			rows: args.rows,
			staggeredTimestamps: true,
			matchScore: true,
			history: { profileId: "profile-1", everyNth: 3, duration: 3000 },
			progress: true,
			profile: { id: "profile-1" },
			technicalFilters: true,
			workerJobs: WORKER_ROWS,
			series: { shows: 100, seasons: 2, episodesPerSeason: 10 },
			// Keywords/collections are empty without this, so their plan cases
			// would not prove the planner can use the new composites.
			repositoryExtras: true,
		});
		// The upcoming-calendar case needs episode air dates spread over a year so
		// the episode branch seeks a range instead of walking every row.
		db.run("UPDATE episodes SET air_date = date('2026-01-01', '+' || ((rowid * 37) % 700) || ' days')");

		return seedNow;
	},
});

/**
 * Drizzle's `toSQL()` types bind values as `unknown[]`; these statements bind
 * only strings and numbers, so anything else is rejected instead of asserted
 * into a narrower type.
 */
function bindValues(params: readonly unknown[]): Array<string | number> {
	return params.map((param) => {
		if (typeof param === "string" || typeof param === "number") return param;
		throw new Error(`Unsupported bind parameter: ${typeof param}`);
	});
}

task("query-plan audit", async () => {
	const factory = (await database()).factory;
	const db = factory.sqlite;
	const client = factory.getClient();
	const cases = buildCases(args.rows, Date.now());
	const results: PlanResult[] = [];

	for (const queryCase of cases) {
		const built = "build" in queryCase ? queryCase.build(client).toSQL() : { sql: queryCase.sql, params: queryCase.params ?? [] };
		const planRows: PlanRow[] = db
			.query(`EXPLAIN QUERY PLAN ${built.sql}`)
			.all(...bindValues(built.params))
			.map((row) => ({ detail: isRecord(row) && typeof row.detail === "string" ? row.detail : "" }));
		results.push({
			name: queryCase.name,
			detail: planRows.map((row) => row.detail.trim()).join(" | "),
			flags: planFlags(planRows, queryCase.requireIndex, queryCase.rejectIndexWalk ?? false, queryCase.requireSearch ?? false),
			accepted: (queryCase.knownStructural ?? false) || (queryCase.knownTradeoff ?? false),
		});
	}

	printTable(
		"Query plans (flags: temp-b-tree = ORDER BY sort, full-scan = unindexed table scan, index-walk = broad index used for a rare filter)",
		["query", "flags", "plan"],
		results.map((result) => [result.name, result.flags.length > 0 ? result.flags.join(",") : "ok", result.detail]),
	);

	const flagged = results.filter((result) => result.flags.length > 0);
	const unexpected = flagged.filter((result) => !result.accepted);
	if (flagged.length > 0) {
		console.log(`\n[query-plan] ${flagged.length}/${results.length} queries flagged (${flagged.length - unexpected.length} accepted):`);
		for (const result of flagged) console.log(`  - ${result.name}: ${result.flags.join(", ")}${result.accepted ? " [accepted]" : ""}`);
	} else {
		console.log(`\n[query-plan] all ${results.length} queries use index-supported plans.`);
	}

	return {
		ok: unexpected.length === 0,
		data: {
			flagged: flagged.length,
			accepted: flagged.length - unexpected.length,
			total: results.length,
			metrics: {
				"query-plan unexpected": metric(unexpected.length, false),
				"query-plan flagged": metric(flagged.length, false),
				"query-plan audited": metric(results.length, true),
			},
		},
	};
});
