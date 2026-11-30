/**
 * Query-plan audit.
 *
 * Boots an isolated, migrated and seeded database and runs `EXPLAIN QUERY PLAN`
 * over the SQL shapes the hot repositories emit. The goal is not timing but
 * structure: flag `TEMP B-TREE` (an ORDER BY that no index can serve) and
 * full-table `SCAN`s, which are the failure modes that grow with catalog size.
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

import { printTable, suiteArgs, task } from "benchkit";
import { isRecord } from "@/utils/type.utils";
import { benchDb } from "./lib/db.fixture";
import { deepestAcceptedOffset } from "./lib/pagination.fixture";
import { seedCatalog } from "./lib/seed.utils";

export const meta = { description: "EXPLAIN QUERY PLAN audit (flags TEMP B-TREE sorts and full table scans)" };

/** Pending worker jobs seeded so the claim query has a realistic backlog to scan. */
const WORKER_ROWS = 10_000;

interface QueryCase {
	name: string;
	sql: string;
	params?: ReadonlyArray<string | number>;
	/** Flag is expected and accepted (computed sort, cached consumer) — does not fail --strict. */
	knownStructural?: boolean;
	/** Unindexed on purpose: the write cost outweighs the rare read — does not fail --strict. */
	knownTradeoff?: boolean;
	/** The plan must search this index, not just avoid a temp B-tree. */
	requireIndex?: string;
}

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
function planFlags(rows: readonly PlanRow[], requiredIndex?: string): string[] {
	const flags = new Set<string>();
	let usesRequiredIndex = false;
	for (const row of rows) {
		const detail = row.detail.trim();
		if (requiredIndex && detail.includes(`USING INDEX ${requiredIndex}`)) usesRequiredIndex = true;
		if (detail.includes("TEMP B-TREE")) flags.add("temp-b-tree");
		// `SCAN (subquery-N)` is a co-routine/materialized subquery, not a base-table
		// scan; only `SCAN <table>` with no index is a real full scan.
		else if (detail.startsWith("SCAN ") && !detail.includes("USING") && !detail.includes("VIRTUAL") && !detail.includes("("))
			flags.add("full-scan");
	}
	if (requiredIndex && !usesRequiredIndex) flags.add("missing-index");

	return [...flags];
}

function buildCases(rows: number, now: number): QueryCase[] {
	// The deepest offset the HTTP route still accepts (9,984 at limit 24); a
	// larger OFFSET would measure a shape no admitted request can produce.
	const deepOffset = Math.min(Math.max(0, Math.floor(rows / 2)), deepestAcceptedOffset(24));
	const metadataColumns =
		"id, stable_key, title, original_title, overview, tagline, type, status, release_date, origin_country, budget, revenue, popularity, match_score, has_missing_translation, created_at, updated_at";
	const hasMedia = "EXISTS (SELECT 1 FROM media_files WHERE media_files.metadata_id = metadata.id)";
	const baseCases: QueryCase[] = [
		{
			name: "metadata browse (ORDER BY title, id)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE ${hasMedia} ORDER BY title, id LIMIT 24 OFFSET 0`,
		},
		{
			name: "metadata deep offset page (accepted ceiling)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE ${hasMedia} ORDER BY title, id LIMIT 24 OFFSET ${deepOffset}`,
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
			sql: `SELECT ${metadataColumns} FROM metadata WHERE ${hasMedia} ORDER BY COALESCE(sort_title, title) COLLATE NOCASE, id LIMIT 24`,
		},
		{
			name: "metadata filtered (year + genre)",
			knownStructural: true,
			sql: `SELECT ${metadataColumns} FROM metadata WHERE release_date >= '2020-01-01' AND release_date <= '2023-12-31' AND EXISTS (SELECT 1 FROM metadata_genres WHERE metadata_genres.metadata_id = metadata.id AND metadata_genres.genre_id IN ('genre-1')) AND ${hasMedia} ORDER BY title, id LIMIT 24`,
		},
		{
			name: "metadata typed sortTitle browse (index-hardening)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND ${hasMedia} ORDER BY COALESCE(sort_title, title) COLLATE NOCASE, id LIMIT 24`,
		},
		{
			name: "metadata typed title browse (index-hardening)",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND ${hasMedia} ORDER BY title, id LIMIT 24`,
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
			sql: "SELECT watched_history.id FROM watched_history INNER JOIN media_files ON media_files.id = watched_history.media_file_id INNER JOIN metadata ON metadata.id = media_files.metadata_id LEFT JOIN episodes ON episodes.id = media_files.episode_id LEFT JOIN seasons ON seasons.id = episodes.season_id WHERE watched_history.profile_id = 'profile-1' ORDER BY watched_history.watched_at DESC LIMIT 50 OFFSET 0",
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
	];

	return [...baseCases, ...buildFilterCases(rows, now, metadataColumns)];
}

/** 1.4.0 filters/sorts: SQL shapes mirror the metadata and media-file query maps,
 * including the profile-scoped EXISTS probes and LOWER() codec/alias matching.
 * The seeder supplies the denormalized columns and stream rows. */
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
			sql: `SELECT ${metadataColumns} FROM metadata WHERE latest_media_created_at >= ? AND latest_media_created_at <= ? ORDER BY title, id LIMIT 24`,
			params: [now - 3600, now + rows + 3600],
		},
		{
			name: "1.4.0 metadata typed added-date filter",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND latest_media_created_at >= ? AND latest_media_created_at <= ? ORDER BY title, id LIMIT 24`,
			params: [now - 3600, now + rows + 3600],
		},
		{
			name: "1.4.0 metadata hasPoster filter",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE has_poster = 1 ORDER BY title, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata typed hasPoster filter",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE type = 'movie' AND has_poster = 1 ORDER BY title, id LIMIT 24`,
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
			name: "1.4.0 metadata min-duration EXISTS probe",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE EXISTS (SELECT 1 FROM media_files WHERE media_files.metadata_id = metadata.id AND media_files.duration >= 3600) ORDER BY title, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata library EXISTS probe",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE EXISTS (SELECT 1 FROM media_files WHERE media_files.metadata_id = metadata.id AND media_files.library_id = 'lib-bench') ORDER BY title, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata watched-status EXISTS probe",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE EXISTS (SELECT 1 FROM media_files INNER JOIN playback_progress ON playback_progress.media_file_id = media_files.id WHERE media_files.metadata_id = metadata.id AND playback_progress.profile_id = 'profile-1' AND playback_progress.completed = 1) ORDER BY title, id LIMIT 24`,
		},
		{
			name: "1.4.0 metadata liked-rating EXISTS probe",
			sql: `SELECT ${metadataColumns} FROM metadata WHERE EXISTS (SELECT 1 FROM user_ratings WHERE user_ratings.metadata_id = metadata.id AND user_ratings.profile_id = 'profile-1' AND user_ratings.rating > 0) ORDER BY title, id LIMIT 24`,
		},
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
			name: "1.4.0 media files enabled filter",
			sql: "SELECT id, file_name FROM media_files WHERE is_enabled = 1 ORDER BY created_at DESC, id DESC LIMIT 50",
		},
		{
			name: "1.4.0 media files default filter",
			sql: "SELECT id, file_name FROM media_files WHERE is_default = 1 ORDER BY created_at DESC, id DESC LIMIT 50",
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
	];
}

const args = suiteArgs();

const database = benchDb({
	label: "plan",
	rows: args.rows,
	analyze: true,
	seed: (db) =>
		seedCatalog(db, {
			rows: args.rows,
			staggeredTimestamps: true,
			matchScore: true,
			history: { profileId: "profile-1", everyNth: 3, duration: 3000 },
			progress: true,
			profile: { id: "profile-1" },
			technicalFilters: true,
			workerJobs: WORKER_ROWS,
		}),
});

task("query-plan audit", async () => {
	const factory = (await database()).factory;
	const db = factory.sqlite;
	const cases = buildCases(args.rows, Date.now());
	const results: PlanResult[] = [];

	for (const queryCase of cases) {
		const planRows: PlanRow[] = db
			.query(`EXPLAIN QUERY PLAN ${queryCase.sql}`)
			.all(...(queryCase.params ?? []))
			.map((row) => ({ detail: isRecord(row) && typeof row.detail === "string" ? row.detail : "" }));
		results.push({
			name: queryCase.name,
			detail: planRows.map((row) => row.detail.trim()).join(" | "),
			flags: planFlags(planRows, queryCase.requireIndex),
			accepted: (queryCase.knownStructural ?? false) || (queryCase.knownTradeoff ?? false),
		});
	}

	printTable(
		"Query plans (flags: temp-b-tree = ORDER BY sort, full-scan = unindexed table scan)",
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
		data: { flagged: flagged.length, accepted: flagged.length - unexpected.length, total: results.length },
	};
});
