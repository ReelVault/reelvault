import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { bench, fmtMs, metric, printTable, suiteArgs, task } from "benchkit";

import { serverConfig } from "@/config/server/server.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { cleanupOrphanSubtitleCaches } from "@/modules/subtitles/files/subtitle-cache-cleanup.service";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { readCatalogFilterValues } from "@/repositories/catalog/catalog-filter-options.reader";
import { markLatestMediaCreatedAt } from "@/repositories/catalog/metadata/media-presence.writer";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { refreshRuntimeSeconds } from "@/repositories/catalog/metadata/runtime-seconds.writer";
import { searchUniversal } from "@/repositories/catalog/universal-search.reader";
import { getCatalogFilterOptions } from "@/services/catalog/catalog-filter-options.service";
import { getFacets } from "@/services/catalog/metadata/records/catalog-reads.reader";
import { updateRefreshedMetadata } from "@/services/catalog/metadata/refresh/metadata-refresh.runtime";
import {
	CATALOG_LIST_PATH_PREFIXES,
	invalidateCatalogListsInBackground,
	invalidateResponseBodiesForPathPrefixes,
	responseBodyEpoch,
	setEtagResponseBody,
} from "@/utils/cache/response-body.cache";

import { seedCatalog } from "./lib/seed.utils";

export const meta = {
	description:
		"Database audit units: write guards, catalog aggregates, search, cache invalidation, retention sweeps (event-loop stall + RSS)",
};

const PROFILE_ID = "profile-bench";
const TITLE_ID = "meta-0000001";

const args = suiteArgs();

console.log("[db-audit] migrating isolated benchmark database...");
databaseFactory.migrate();
console.log(`[db-audit] seeding ${args.rows} catalog rows...`);
seedCatalog(databaseFactory.sqlite, {
	rows: args.rows,
	technicalFilters: true,
	variedReleaseYears: true,
	repositoryExtras: true,
	people: 200,
	history: { profileId: PROFILE_ID, everyNth: 3, duration: 6000 },
	profile: { id: PROFILE_ID },
	analyze: true,
});
// A live database already holds consistent derived columns; make the seed the same so "unchanged" writes are truly unchanged.
databaseFactory.sqlite.run(
	"UPDATE metadata SET runtime_seconds = (SELECT MAX(duration) FROM media_files WHERE media_files.metadata_id = metadata.id), latest_media_created_at = (SELECT MAX(created_at) FROM media_files WHERE media_files.metadata_id = metadata.id)",
);

const iterations = args.iterations;

// ─── Aggregates the catalog UI loads on every filter panel ───────────────────

bench("readCatalogFilterValues (all options)", async () => await readCatalogFilterValues(), {
	warmup: 2,
	iterations: Math.min(iterations, 20),
});
bench("getCatalogFilterOptions (request path)", async () => await getCatalogFilterOptions(), {
	warmup: 2,
	iterations: Math.min(iterations, 20),
});
const allFacets = [
	"decade",
	"year",
	"type",
	"status",
	"hasPoster",
	"watched",
	"rating",
	"resolution",
	"subtitleLanguage",
	"audioLanguage",
	"genre",
	"library",
] as const;
bench(
	"metadataRepository.findFacets (all metadata facets)",
	async () => await metadataRepository.findFacets({}, [...allFacets], PROFILE_ID),
	{
		warmup: 2,
		iterations: Math.min(iterations, 20),
	},
);
// getFacets accepts at most 10 facets (validation.too_many_facets); the full 12-facet list above stays repository-only.
bench("getFacets (10 facets, request path)", async () => await getFacets({ facets: [...allFacets].slice(0, 10) }, PROFILE_ID), {
	warmup: 2,
	iterations: Math.min(iterations, 20),
});

// ─── Universal search: cost follows the number of hits ───────────────────────

bench("searchUniversal (wide phrase, page 1)", async () => await searchUniversal({ q: "benchmark", page: 1, limit: 24 }), {
	warmup: 2,
	iterations: Math.min(iterations, 20),
});
bench("searchUniversal (wide phrase, page 20)", async () => await searchUniversal({ q: "benchmark", page: 20, limit: 24 }), {
	warmup: 2,
	iterations: Math.min(iterations, 20),
});
bench("searchUniversal (narrow phrase)", async () => await searchUniversal({ q: "star odyssey 1234", page: 1, limit: 24 }), {
	warmup: 2,
	iterations,
});

// ─── Writes that change nothing ──────────────────────────────────────────────

interface TitleRow {
	title: string;
	original_title: string | null;
	overview: string | null;
	tagline: string | null;
	release_date: string;
	status: string | null;
	budget: number | null;
	revenue: number | null;
	popularity: number;
}

function currentRefreshValues() {
	const row = databaseFactory.sqlite
		.query<TitleRow, [string]>(
			"SELECT title, original_title, overview, tagline, release_date, status, budget, revenue, popularity FROM metadata WHERE id = ?",
		)
		.get(TITLE_ID);
	if (!row) throw new Error("db-audit: the benchmark title is missing");

	return {
		title: row.title,
		originalTitle: row.original_title ?? undefined,
		overview: row.overview ?? undefined,
		tagline: row.tagline ?? undefined,
		releaseDate: row.release_date,
		status: row.status ?? undefined,
		budget: row.budget ?? undefined,
		revenue: row.revenue ?? undefined,
		popularity: row.popularity,
	};
}

bench("metadata refresh write (provider values unchanged)", async () => await updateRefreshedMetadata(TITLE_ID, currentRefreshValues()), {
	warmup: 5,
	iterations,
});
let overviewTick = 0;
bench(
	"metadata refresh write (overview changed)",
	async () => await updateRefreshedMetadata(TITLE_ID, { ...currentRefreshValues(), overview: `Bench overview ${overviewTick++}` }),
	{ warmup: 5, iterations },
);
bench("refreshRuntimeSeconds (stored value already right)", async () => await refreshRuntimeSeconds([TITLE_ID]), { warmup: 5, iterations });
bench(
	"markLatestMediaCreatedAt (older file, stamp already newer)",
	async () => await markLatestMediaCreatedAt(TITLE_ID, new Date(1_000_000_000)),
	{ warmup: 5, iterations },
);

// ─── What a write costs the WAL, and the event-loop stalls of the sweeps ─────

function median(values: number[]): number {
	return values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0;
}

/** Longest gap a 1 ms timer saw while `run` executed, plus the resident-set growth. */
async function measureStall(run: () => Promise<unknown>): Promise<{ totalMs: number; stallMs: number; rssMb: number }> {
	Bun.gc(true);
	const rssBefore = process.memoryUsage().rss;
	let last = performance.now();
	let stall = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		stall = Math.max(stall, now - last - 1);
		last = now;
	}, 1);
	const startedAt = performance.now();
	await run();
	const totalMs = performance.now() - startedAt;
	await Bun.sleep(5);
	clearInterval(timer);

	return { totalMs, stallMs: stall, rssMb: Math.max(0, process.memoryUsage().rss - rssBefore) / 1024 / 1024 };
}

function walBytes(): number {
	return Bun.file(`${databaseFactory.sqlite.filename}-wal`).size;
}

task("db-audit: event-loop stall of the catalog aggregates", async () => {
	const facets = [
		"decade",
		"year",
		"type",
		"status",
		"hasPoster",
		"watched",
		"rating",
		"resolution",
		"subtitleLanguage",
		"audioLanguage",
		"genre",
		"library",
	] as const;
	const cases: Array<[string, () => Promise<unknown>]> = [
		["readCatalogFilterValues", async () => await readCatalogFilterValues()],
		["findFacets (12 facets)", async () => await metadataRepository.findFacets({}, [...facets], PROFILE_ID)],
	];
	const rows: string[][] = [];
	const metrics: Record<string, ReturnType<typeof metric>> = {};
	for (const [label, run] of cases) {
		await run();
		const samples: Array<{ totalMs: number; stallMs: number }> = [];
		for (let index = 0; index < 5; index++) samples.push(await measureStall(run));
		const totalMs = median(samples.map((sample) => sample.totalMs));
		const stallMs = median(samples.map((sample) => sample.stallMs));
		rows.push([label, fmtMs(totalMs), fmtMs(stallMs)]);
		metrics[`${label} total ms`] = metric(totalMs, false);
		metrics[`${label} longest stall ms`] = metric(stallMs, false);
	}
	printTable("Catalog aggregates (median of 5)", ["read", "total", "longest loop stall"], rows);

	return { ok: true, data: { metrics } };
});

task("db-audit: WAL bytes per write that changes nothing", async () => {
	const sqlite = databaseFactory.sqlite;
	const rounds = 2000;
	const rows: string[][] = [];
	const metrics: Record<string, ReturnType<typeof metric>> = {};
	const cases: Array<[string, () => Promise<unknown>]> = [
		["refresh write, provider values unchanged", async () => await updateRefreshedMetadata(TITLE_ID, currentRefreshValues())],
		["refreshRuntimeSeconds, value already right", async () => await refreshRuntimeSeconds([TITLE_ID])],
		["markLatestMediaCreatedAt, stamp already newer", async () => await markLatestMediaCreatedAt(TITLE_ID, new Date(1_000_000_000))],
	];
	for (const [label, run] of cases) {
		sqlite.run("PRAGMA wal_checkpoint(TRUNCATE)");
		const before = walBytes();
		const startedAt = performance.now();
		for (let index = 0; index < rounds; index++) await run();
		const perCallUs = ((performance.now() - startedAt) * 1000) / rounds;
		const perCallBytes = (walBytes() - before) / rounds;
		rows.push([label, `${perCallUs.toFixed(1)} µs`, `${perCallBytes.toFixed(0)} B`]);
		metrics[`${label} µs`] = metric(perCallUs, false);
		metrics[`${label} WAL B`] = metric(perCallBytes, false);
	}
	printTable(`WAL growth per call (${rounds} calls each)`, ["write", "time/call", "WAL/call"], rows);

	return { ok: true, data: { metrics } };
});

task("db-audit: response-body invalidation storm (ingest of 500 files)", () => {
	const files = 500;
	const keys = 4000;
	const fill = () => {
		for (let index = 0; index < keys; index++) setEtagResponseBody(`/v1/metadata/page-${index}|profile-${index % 50}`, "{}", `e${index}`);
	};
	const rows: string[][] = [];
	const metrics: Record<string, ReturnType<typeof metric>> = {};
	const variants: Array<[string, () => void]> = [
		["flush after every file (before)", () => invalidateResponseBodiesForPathPrefixes(CATALOG_LIST_PATH_PREFIXES)],
		["flush coalesced per 2 s window (after)", invalidateCatalogListsInBackground],
	];
	for (const [label, flush] of variants) {
		fill();
		const epochBefore = responseBodyEpoch();
		const startedAt = performance.now();
		for (let index = 0; index < files; index++) {
			flush();
			setEtagResponseBody(`/v1/metadata/refill-${index}|profile-1`, "{}", `r${index}`);
		}
		const totalMs = performance.now() - startedAt;
		const flushes = responseBodyEpoch() - epochBefore;
		rows.push([label, String(flushes), fmtMs(totalMs)]);
		metrics[`${label} flushes`] = metric(flushes, false);
	}
	printTable(`Cache flushes while ${files} files arrive (${keys} cached bodies)`, ["variant", "flushes", "total"], rows);

	return { ok: true, data: { metrics } };
});

task("db-audit: subtitle cache sweep over a large subtitles table", async () => {
	const sqlite = databaseFactory.sqlite;
	const mediaFileIds = sqlite
		.query<{ id: string }, []>("SELECT id FROM media_files LIMIT 50000")
		.all()
		.map((row) => row.id);
	const now = Math.floor(Date.now() / 1000);
	const insert = sqlite.prepare(
		"INSERT INTO subtitles (id, media_file_id, language, label, format, type, stream_index, created_at, updated_at) VALUES (?, ?, 'eng', 'x', 'subrip', 'embedded', ?, ?, ?)",
	);
	const subtitleRows = 400_000;
	const present: string[] = [];
	sqlite.run("BEGIN");
	for (let index = 0; index < subtitleRows; index++) {
		const id = crypto.randomUUID();
		const mediaFileId = mediaFileIds[index % mediaFileIds.length];
		if (mediaFileId === undefined) throw new Error("db-audit: the seeded database has no media files for the subtitle rows");

		insert.run(id, mediaFileId, Math.floor(index / mediaFileIds.length), now, now);
		if (index % 100 === 0) present.push(id);
	}
	sqlite.run("COMMIT");

	const directory = serverConfig.paths.subtitles;
	mkdirSync(directory, { recursive: true });
	const old = new Date(Date.now() - 3_600_000);
	for (const [index, id] of present.entries()) {
		if (index >= 1000) break;
		const path = join(directory, `${id}.vtt`);
		writeFileSync(path, "WEBVTT\n");
		utimesSync(path, old, old);
	}
	for (let index = 0; index < 1000; index++) {
		const path = join(directory, `${crypto.randomUUID()}.vtt`);
		writeFileSync(path, "WEBVTT\n");
		utimesSync(path, old, old);
	}

	const result = await measureStall(async () => await cleanupOrphanSubtitleCaches({ dryRun: true, minAgeMs: 0 }));
	printTable(
		`cleanupOrphanSubtitleCaches (${subtitleRows} subtitle rows, 2000 files, dry run)`,
		["total", "longest loop stall", "RSS growth"],
		[[fmtMs(result.totalMs), fmtMs(result.stallMs), `${result.rssMb.toFixed(0)} MB`]],
	);

	return {
		ok: true,
		data: {
			metrics: {
				"sweep total ms": metric(result.totalMs, false),
				"sweep stall ms": metric(result.stallMs, false),
				"sweep rss MB": metric(result.rssMb, false),
			},
		},
	};
});

task("db-audit: retention sweeps over expired rows", async () => {
	const sqlite = databaseFactory.sqlite;
	const userId = sqlite.query<{ id: string }, []>("SELECT id FROM users LIMIT 1").get()?.id;
	if (!userId) throw new Error("db-audit: the seeded database has no user for the session rows");
	const expired = 50_000;
	const insert = sqlite.prepare("INSERT INTO session (id, token, userId, expiresAt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
	const past = Math.floor(Date.now() / 1000) - 86_400;
	sqlite.run("BEGIN");
	for (let index = 0; index < expired; index++) insert.run(`bench-session-${index}`, `token-${index}`, userId, past, past, past);
	sqlite.run("COMMIT");

	let deleted = 0;
	const result = await measureStall(async () => {
		deleted = await sessionsRepository.deleteExpired();
	});
	printTable(
		`sessionsRepository.deleteExpired (${expired} expired sessions)`,
		["total", "longest loop stall", "RSS growth", "deleted"],
		[[fmtMs(result.totalMs), fmtMs(result.stallMs), `${result.rssMb.toFixed(1)} MB`, String(deleted)]],
	);

	return {
		ok: deleted === expired,
		data: { metrics: { "expire total ms": metric(result.totalMs, false), "expire stall ms": metric(result.stallMs, false) } },
	};
});
