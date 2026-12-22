/**
 * Universal search against an EXTERNAL real catalog copy, with pinned results.
 *
 *   RV_SEARCH_DB=/path/to/reelvault.sqlite bun run benchmark universal-search
 *   RV_SEARCH_DB=/path/to/reelvault.sqlite RV_SEARCH_GOLDEN=/tmp/opencode/universal-golden.json bun run benchmark universal-search
 *
 * With RV_SEARCH_GOLDEN set, the hardcoded pins below are skipped and each
 * case's ordered ids + total are compared against that JSON file instead;
 * when the file does not exist yet it is written from the current code.
 * Without it, the pinned behavior is unchanged.
 * The database is opened read-only, so the benchmark never writes to the copy.
 * Each case pins the complete ordered id list and the total from the catalog
 * snapshot; a ranking or result-set change fails the task even if it is faster.
 * "cold" is the first call in the process (empty SQLite page cache), "warm p50"
 * is the median of `--iterations` repeats on the same connection.
 */

import { Database } from "bun:sqlite";
import { mock } from "bun:test";

import type { UniversalSearchResponse } from "@reelvault/sdk/common";
import { fmtMs, metric, printTable, suiteArgs, summarizeLatencies, task, type TaskMetrics } from "benchkit";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { relations } from "@/integrations/drizzle-orm/relations.schema";
import type { UniversalSearchInput } from "@/repositories/catalog/universal-search.reader";
import { isRecord } from "@/utils/types/type.utils";

export const meta = { optIn: true, description: "Universal search p50 on a real catalog copy, with pinned ranking" };

interface PinnedCase {
	name: string;
	input: UniversalSearchInput;
	total: number;
	ids: readonly string[];
}

interface GoldenCase {
	total: number;
	ids: readonly string[];
}

type GoldenFile = Record<string, GoldenCase>;

const STAR_IDS: readonly string[] = [
	"movie:01a01186-af6b-7594-963a-c2389911eee1",
	"movie:01a011e8-17ff-77c7-9b59-2ca027fff093",
	"tv_show:01a01688-3abb-77a8-a702-d2317bd4e7c5",
	"movie:01a011b0-1df2-724f-a34f-5460e63e3c56",
	"movie:01a011bf-49ba-70ed-a91b-64eb82d02fce",
	"movie:01a01175-785c-76ca-84be-f6d29dee7975",
	"movie:01a011a1-c2f9-715f-9db4-fa62ee78584e",
	"movie:01a01147-45ac-751d-a4bd-fd9e5b76cf32",
	"tv_show:01a015f8-5233-729e-b70f-233153ce97c1",
	"tv_show:01a01644-1747-735d-b555-7d644a6ce88a",
	"movie:01a01189-b9ac-73c0-89ed-3f742b3a87b7",
	"movie:01a0119b-9089-7650-acb7-dbf056f0e07a",
	"movie:01a011a7-7b0a-7287-be0c-068c94a99779",
	"tv_show:01a015e1-6dc7-7208-b05a-8831f000eaf9",
	"tv_show:01a015d1-835c-70af-94c7-b13b13e57200",
	"movie:01a0118f-3a44-77e1-bfa5-3ae465013b8b",
	"movie:01a01195-6e41-76e9-acc8-e4fcc78b2cc3",
	"tv_show:01a015b5-8011-7642-b6b2-97be54faf17e",
	"movie:01a0118c-72e5-733e-9940-71ad79523195",
	"movie:01a01136-8e17-744b-9030-c58ffa8a6a24",
	"movie:01a01185-158f-71b5-a2f1-dd888440698b",
	"tv_show:01a1f627-0204-74bf-9de1-e5cfc19fe05d",
	"tv_show:01a01534-3445-753c-8ad6-2507f72e1ea0",
	"movie:01a01145-f918-772b-b494-1bc16e4f54db",
];

const MOVIE_IDS: readonly string[] = [
	"movie:01a01186-af6b-7594-963a-c2389911eee1",
	"movie:01a011e8-17ff-77c7-9b59-2ca027fff093",
	"movie:01a011b0-1df2-724f-a34f-5460e63e3c56",
	"movie:01a011bf-49ba-70ed-a91b-64eb82d02fce",
	"movie:01a01175-785c-76ca-84be-f6d29dee7975",
	"movie:01a011a1-c2f9-715f-9db4-fa62ee78584e",
	"movie:01a01147-45ac-751d-a4bd-fd9e5b76cf32",
	"movie:01a01189-b9ac-73c0-89ed-3f742b3a87b7",
	"movie:01a0119b-9089-7650-acb7-dbf056f0e07a",
	"movie:01a011a7-7b0a-7287-be0c-068c94a99779",
	"movie:01a0118f-3a44-77e1-bfa5-3ae465013b8b",
	"movie:01a01195-6e41-76e9-acc8-e4fcc78b2cc3",
	"movie:01a0118c-72e5-733e-9940-71ad79523195",
	"movie:01a01136-8e17-744b-9030-c58ffa8a6a24",
	"movie:01a01185-158f-71b5-a2f1-dd888440698b",
	"movie:01a01145-f918-772b-b494-1bc16e4f54db",
	"movie:01a0114a-ef4d-74ea-b7c8-1d1a48062c9e",
	"movie:01a0114e-c147-7518-bb22-daf06b2aec9d",
	"movie:01a011b4-394c-71bf-aab4-f6a2c47a87ca",
	"movie:01a011cc-f536-72be-b766-99958f4f8a85",
	"movie:01a05f6a-7fa4-73d8-a160-09e698be43c8",
	"movie:01a01156-0185-7629-8cb1-2dd5f60c5d03",
	"movie:01a01144-2c3e-740b-b5f5-c202bfb1f958",
	"movie:01a1ec7d-66c2-70c6-970d-f1139519cf5f",
];

const TYPO_IDS: readonly string[] = [
	"movie:01a0116c-3478-77cf-b4b3-8cbae939a968",
	"movie:01a01143-d1a6-7678-b4da-00898f3bbd29",
	"movie:01a011db-5167-742d-95ec-7b025dcb9089",
	"movie:01a20f03-a2b7-75cb-8121-721a62294e72",
	"movie:01a01157-87f2-71ca-8082-de8715dea497",
	"movie:01a01172-6d08-77ed-a483-24d50ef451f8",
	"movie:01a01174-91e4-73ab-a582-1c39b78bd492",
	"movie:01a0116f-7e32-74fa-9a2c-76a3036c71ec",
	"movie:01a1d690-bec8-7205-bb10-0939d2a540ac",
	"movie:01a01178-aa97-724c-8b98-2ae82680274c",
	"movie:01a011b8-cf92-7298-a478-f092ce52119a",
	"movie:01a011d4-e27b-719e-8fe6-7030539b6618",
	"movie:01a01184-81c2-71b5-a04d-03684fd4ed39",
	"movie:01a011a3-532b-71e9-83cb-2990b1bcaf47",
	"movie:01a01135-fd93-7662-be96-139707bf1192",
	"movie:01a01136-d291-7561-b2d0-21b8a04a361a",
	"movie:01a011bc-6998-7341-8900-0c0e8d811336",
	"movie:01a011c5-19dd-749d-8796-3ead44709f9b",
	"movie:01a011d4-ca5c-7061-8af1-0626657b0867",
	"tv_show:01a01651-9ae7-757f-8a3e-887943232a8e",
	"movie:01a01163-d52e-7578-b752-e6a792e5f82e",
	"movie:01a01191-5a3e-747f-ae6a-775163c028de",
	"movie:01a1d690-3e21-7353-910c-9a621cc86ce0",
	"tv_show:01a015de-e35f-71e0-a956-9ce61724aeb6",
];

const CASES: readonly PinnedCase[] = [
	{ name: "star", input: { q: "star", page: 1, limit: 24 }, total: 358, ids: STAR_IDS },
	{
		name: "star & types=movie",
		input: { q: "star", types: ["movie"], page: 1, limit: 24 },
		total: 54,
		ids: MOVIE_IDS,
	},
	{ name: "typo: str", input: { q: "str", page: 1, limit: 24 }, total: 1199, ids: TYPO_IDS },
	{ name: "no hits", input: { q: "zzznotfound", page: 1, limit: 24 }, total: 0, ids: [] },
];

function resultIds(page: UniversalSearchResponse): string[] {
	return page.data.map((hit) => `${hit.type}:${hit.id}`);
}

function assertPinned(benchCase: PinnedCase, page: UniversalSearchResponse): void {
	const ids = resultIds(page);
	if (page.total !== benchCase.total || ids.join(",") !== benchCase.ids.join(",")) {
		throw new Error(
			`${benchCase.name}: expected total ${benchCase.total} and ${benchCase.ids.length} pinned ids, got total ${String(page.total)} and ${ids.length}`,
		);
	}
}

function parseGolden(text: string): GoldenFile {
	const parsed: unknown = JSON.parse(text);
	if (!isRecord(parsed)) throw new Error("RV_SEARCH_GOLDEN: expected a JSON object keyed by case name");
	const golden: GoldenFile = {};
	for (const [name, value] of Object.entries(parsed)) {
		if (!isRecord(value) || typeof value.total !== "number" || !Array.isArray(value.ids)) {
			throw new Error(`RV_SEARCH_GOLDEN: case "${name}" must hold a numeric total and an ids array`);
		}
		const ids = value.ids.filter((id): id is string => typeof id === "string");
		if (ids.length !== value.ids.length) throw new Error(`RV_SEARCH_GOLDEN: case "${name}" ids must all be strings`);
		golden[name] = { total: value.total, ids };
	}

	return golden;
}

function assertGolden(benchCase: PinnedCase, page: UniversalSearchResponse, golden: GoldenFile, capturing: boolean): void {
	const ids = resultIds(page);
	const expected = golden[benchCase.name];
	if (!expected) {
		if (!capturing) throw new Error(`${benchCase.name}: no golden entry; delete the golden file to recapture it`);
		if (page.total === null) throw new Error(`${benchCase.name}: cannot capture a golden entry for a cursor page (total is null)`);
		golden[benchCase.name] = { total: page.total, ids };
		return;
	}
	if (page.total !== expected.total || ids.join(",") !== expected.ids.join(",")) {
		throw new Error(
			`${benchCase.name}: expected golden total ${expected.total} and ${expected.ids.length} ids, got total ${String(page.total)} and ${ids.length}`,
		);
	}
}

function checkCase(benchCase: PinnedCase, page: UniversalSearchResponse, golden: GoldenFile | undefined, capturing: boolean): void {
	if (!golden) {
		assertPinned(benchCase, page);
		return;
	}
	assertGolden(benchCase, page, golden, capturing);
}

const args = suiteArgs();
const dbPath = process.env.RV_SEARCH_DB;
const goldenPath = process.env.RV_SEARCH_GOLDEN;

if (dbPath) {
	task("universal search: real catalog, pinned ranking", async () => {
		const sqlite = new Database(dbPath, { readonly: true });
		// Redirect the reader's reads to a read-only connection without changing
		// production code or writing to the catalog copy. The module is replaced
		// before the reader is imported, so its binding resolves to this client.
		const client = drizzle({ client: sqlite, relations });
		await mock.module("@/integrations/drizzle-orm/database.factory", () => ({ databaseFactory: { getClient: () => client } }));
		const { searchUniversal } = await import("@/repositories/catalog/universal-search.reader");

		let golden: GoldenFile | undefined;
		let capturing = false;
		if (goldenPath) {
			const file = Bun.file(goldenPath);
			if (await file.exists()) {
				golden = parseGolden(await file.text());
			} else {
				golden = {};
				capturing = true;
			}
		}

		try {
			const rows: Array<[string, string, string, string, string, string]> = [];
			const metrics: TaskMetrics = {};
			for (const benchCase of CASES) {
				const coldStart = performance.now();
				const cold = await searchUniversal(benchCase.input);
				const coldMs = performance.now() - coldStart;
				checkCase(benchCase, cold, golden, capturing);

				const latencies: number[] = [];
				for (let index = 0; index < args.iterations; index++) {
					const startedAt = performance.now();
					const page = await searchUniversal(benchCase.input);
					latencies.push(performance.now() - startedAt);
					if (index === args.iterations - 1) checkCase(benchCase, page, golden, capturing);
				}
				const warm = summarizeLatencies(latencies);
				rows.push([benchCase.name, fmtMs(coldMs), fmtMs(warm.p50Ms), fmtMs(warm.p95Ms), String(cold.total), String(cold.data.length)]);
				metrics[`${benchCase.name} cold ms`] = metric(coldMs, false);
				metrics[`${benchCase.name} warm p50 ms`] = metric(warm.p50Ms, false);
				metrics[`${benchCase.name} warm p95 ms`] = metric(warm.p95Ms, false);
			}

			if (goldenPath && capturing && golden) {
				await Bun.write(goldenPath, `${JSON.stringify(golden, null, "\t")}\n`);
				console.log(`[universal-search] wrote golden file ${goldenPath}`);
			}

			printTable(
				`Universal search on real catalog (${dbPath}, ${args.iterations} warm iterations)`,
				["case", "cold", "warm p50", "warm p95", "total", "ids"],
				rows,
			);

			return { ok: true, data: { cases: CASES.length, iterations: args.iterations, metrics } };
		} finally {
			mock.restore();
			sqlite.close();
		}
	});
} else {
	console.log("[universal-search] skipped — set RV_SEARCH_DB=/path/to/real/reelvault.sqlite");
}
