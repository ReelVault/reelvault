import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HOUR } from "@/config/server/server.constants";
import { MIB } from "@/utils/bytes/bytes.utils";
import { RecommendationDocumentFrequencyBuilder } from "@/utils/recommendation/recommendation-document-frequency.utils";
import type { RecommendationFeatureStats } from "@/utils/recommendation/recommendation-feature.utils";
import { RecommendationKeywordConcentrationBuilder } from "@/utils/recommendation/recommendation-keyword-concentration.utils";

import type { CensusSnapshotRequest, CensusSnapshotResponse } from "./recommendation-census.snapshot.utils";
import { type CensusWarmWorker, RecommendationCensusStore } from "./recommendation-census.store";

const FILE_NAME = "recommendation-census.v1.json";
const NOW = 1_767_225_600_000;

let directory: string;

function censusStats(): RecommendationFeatureStats {
	const documentFrequency = new RecommendationDocumentFrequencyBuilder();
	documentFrequency.add("genre", "drama", 4);
	documentFrequency.add("keyword", "neo-noir", 2);

	const keywordConcentration = new RecommendationKeywordConcentrationBuilder();
	keywordConcentration.add("neo-noir", 0.5);

	return {
		totalTitles: 7,
		documentFrequency: documentFrequency.build(),
		globalMeanRating: 6.75,
		keywordConcentration: keywordConcentration.build(),
		roleWeights: new Map([
			["Director", 0.92],
			["Writer", 0.31],
		]),
	};
}

class FakeCensusWarmWorker implements CensusWarmWorker {
	readonly requests: CensusSnapshotRequest[] = [];
	terminated = false;
	private readonly messageListeners: Array<(event: MessageEvent<CensusSnapshotResponse>) => void> = [];
	private readonly errorListeners: Array<(event: ErrorEvent) => void> = [];

	postMessage(message: CensusSnapshotRequest): void {
		this.requests.push(message);
	}

	terminate(): void {
		this.terminated = true;
	}

	addEventListener(type: "message", listener: (event: MessageEvent<CensusSnapshotResponse>) => void): void;
	addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
	addEventListener(
		type: "message" | "error",
		listener: ((event: MessageEvent<CensusSnapshotResponse>) => void) | ((event: ErrorEvent) => void),
	): void {
		if (type === "message") {
			this.messageListeners.push((event) => {
				Reflect.apply(listener, undefined, [event]);
			});

			return;
		}
		this.errorListeners.push((event) => {
			Reflect.apply(listener, undefined, [event]);
		});
	}

	reply(response: CensusSnapshotResponse): void {
		const event = new MessageEvent("message", { data: response });
		for (const listener of this.messageListeners) listener(event);
	}

	failWorker(message: string): void {
		const event = new ErrorEvent("error", { message });
		for (const listener of this.errorListeners) listener(event);
	}
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "rv-census-"));
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("recommendation census disk store", () => {
	test("round-trips every census field with literal values across instances", async () => {
		const stats = censusStats();
		await new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).save(stats, NOW);

		const loaded = new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).load();

		expect(loaded).toEqual({ stats, generatedAt: NOW, stale: false });

		const file = JSON.parse(readFileSync(join(directory, FILE_NAME), "utf8")) as Record<string, unknown>;
		expect(file.version).toBe(1);
		expect(file.documentFrequency).toEqual([
			["genre\u0000drama", 4],
			["keyword\u0000neo-noir", 2],
		]);
		expect(file.roleWeights).toEqual([
			["Director", 0.92],
			["Writer", 0.31],
		]);
	});

	test("loads a snapshot whose document-frequency pairs arrive out of order", () => {
		const file = {
			version: 1,
			generatedAt: NOW,
			totalTitles: 7,
			globalMeanRating: 6.75,
			documentFrequency: [
				["keyword\u0000neo-noir", 2],
				["genre\u0000drama", 4],
			],
			keywordConcentration: [["keyword\u0000neo-noir", 0.5]],
			roleWeights: [["Director", 0.92]],
		};
		writeFileSync(join(directory, FILE_NAME), JSON.stringify(file));

		const loaded = new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).load();

		expect(loaded?.stats.documentFrequency.size).toBe(2);
		expect(loaded?.stats.documentFrequency.get("genre\u0000drama")).toBe(4);
		expect(loaded?.stats.documentFrequency.get("keyword\u0000neo-noir")).toBe(2);
	});

	test("treats a file written by another version as a miss", () => {
		const file = {
			version: 2,
			generatedAt: NOW,
			totalTitles: 7,
			globalMeanRating: 6.75,
			documentFrequency: [],
			keywordConcentration: [],
			roleWeights: [],
		};
		writeFileSync(join(directory, FILE_NAME), JSON.stringify(file));

		expect(new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).load()).toBeNull();
	});

	test("treats corrupt JSON as a miss", () => {
		writeFileSync(join(directory, FILE_NAME), "{not-json");

		expect(new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).load()).toBeNull();
	});

	test("refuses to parse a snapshot larger than the byte cap", () => {
		const path = join(directory, FILE_NAME);
		writeFileSync(path, "{}");
		truncateSync(path, 33 * MIB);

		expect(new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).load()).toBeNull();
	});

	test("marks a snapshot at the census TTL boundary stale using the injected clock", async () => {
		const generatedAt = NOW - 2 * HOUR;
		let now = NOW;
		const store = new RecommendationCensusStore({ directory: () => directory, clock: () => now });
		await store.save(censusStats(), generatedAt);

		expect(store.load()?.stale).toBe(true);

		now = generatedAt + HOUR - 1;
		expect(store.load()?.stale).toBe(false);

		now = generatedAt + HOUR;
		expect(store.load()?.stale).toBe(true);
	});

	test("invalidates a fresh snapshot with a dirty marker until the next save", async () => {
		const store = new RecommendationCensusStore({ directory: () => directory, clock: () => NOW });
		await store.save(censusStats(), NOW);
		expect(store.load()?.stale).toBeFalse();

		store.markDirty();
		expect(store.load()?.stale).toBeTrue();

		await store.save(censusStats(), NOW);
		expect(store.load()?.stale).toBeFalse();

		store.clear();
		expect(store.load()).toBeNull();
	});

	test("clears the snapshot without throwing when it is absent", async () => {
		const store = new RecommendationCensusStore({ directory: () => directory, clock: () => NOW });
		await store.save(censusStats(), NOW);
		store.clear();

		expect(store.load()).toBeNull();
		store.clear();
	});
});

describe("recommendation census snapshot warm-up", () => {
	test("warming a fresh store loads the persisted snapshot through the worker", async () => {
		const stats = censusStats();
		await new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).save(stats, NOW);
		const workerEvents: string[] = [];

		const warmed = await new RecommendationCensusStore({
			directory: () => directory,
			clock: () => NOW,
			createWorker: () => {
				const worker = new Worker(new URL("./recommendation-census.worker.ts", import.meta.url).href, { name: "census-warm-test" });
				worker.addEventListener("message", () => workerEvents.push("message"));
				worker.addEventListener("error", () => workerEvents.push("error"));

				return worker;
			},
		}).warm();

		expect(warmed).toEqual({ stats, generatedAt: NOW, stale: false });
		// A broken worker would fall back silently; only the reply proves the worker path served this.
		expect(workerEvents).toEqual(["message"]);
	});

	test("treats warming with no persisted snapshot as a miss", async () => {
		expect(await new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).warm()).toBeNull();
	});

	test("installs the warm worker's reply instead of parsing again on the main thread", async () => {
		await new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).save(censusStats(), NOW);
		const stat = statSync(join(directory, FILE_NAME));
		const workers: FakeCensusWarmWorker[] = [];
		const store = new RecommendationCensusStore({
			directory: () => directory,
			clock: () => NOW,
			createWorker: () => {
				const worker = new FakeCensusWarmWorker();
				workers.push(worker);

				return worker;
			},
		});

		const warmed = store.warm();
		const worker = workers[0];
		if (!worker) throw new Error("warm spawned no worker");
		worker.reply({
			mtimeMs: stat.mtimeMs,
			size: stat.size,
			generatedAt: NOW + 5,
			totalTitles: 7,
			globalMeanRating: 6.75,
			documentFrequency: { ids: ["drama"], kindCodes: new Uint8Array([0]), counts: new Uint32Array([4]) },
			keywordConcentration: { ids: ["neo-noir"], concentrations: new Float64Array([0.5]), sortedIndex: new Uint32Array([0]) },
			roleWeights: [["Director", 0.92]],
		});

		const result = await warmed;
		expect(result?.generatedAt).toBe(NOW + 5);
		expect(result?.stats.totalTitles).toBe(7);
		expect(result?.stats.documentFrequency.get("genre\u0000drama")).toBe(4);
		expect(result?.stats.keywordConcentration?.get("keyword\u0000neo-noir")).toBe(0.5);
		expect(result?.stats.roleWeights?.get("Director")).toBe(0.92);
		expect(store.load()?.generatedAt).toBe(NOW + 5);
		expect(worker.requests).toEqual([{ path: join(directory, FILE_NAME) }]);
		expect(worker.terminated).toBeTrue();
	});

	test("joins a running warm instead of spawning a second worker", async () => {
		const workers: FakeCensusWarmWorker[] = [];
		const store = new RecommendationCensusStore({
			directory: () => directory,
			clock: () => NOW,
			createWorker: () => {
				const worker = new FakeCensusWarmWorker();
				workers.push(worker);

				return worker;
			},
		});

		const first = store.warm();
		const second = store.warm();
		expect(workers).toHaveLength(1);
		workers[0]?.reply(null);

		expect(await first).toBeNull();
		expect(await second).toBeNull();
	});

	test("falls back to the synchronous read when the warm worker fails", async () => {
		const stats = censusStats();
		await new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).save(stats, NOW);
		const workers: FakeCensusWarmWorker[] = [];
		const store = new RecommendationCensusStore({
			directory: () => directory,
			clock: () => NOW,
			createWorker: () => {
				const worker = new FakeCensusWarmWorker();
				workers.push(worker);

				return worker;
			},
		});

		const warmed = store.warm();
		const worker = workers[0];
		if (!worker) throw new Error("warm spawned no worker");
		worker.failWorker("worker exploded");

		expect(await warmed).toEqual({ stats, generatedAt: NOW, stale: false });
		expect(store.load()).toEqual({ stats, generatedAt: NOW, stale: false });
	});
});

describe("recommendation census snapshot keyword concentration", () => {
	test("keeps the last value when persisted keyword concentration keys repeat out of order", async () => {
		const file = {
			version: 1,
			generatedAt: NOW,
			totalTitles: 7,
			globalMeanRating: 6.75,
			documentFrequency: [["genre\u0000drama", 4]],
			keywordConcentration: [
				["keyword\u0000keyword-b", 0.2],
				["keyword\u0000keyword-a", 0.9],
				["keyword\u0000keyword-b", 0.7],
			],
			roleWeights: [["Director", 0.92]],
		};
		writeFileSync(join(directory, FILE_NAME), JSON.stringify(file));

		const store = new RecommendationCensusStore({ directory: () => directory, clock: () => NOW });
		const loaded = store.load();

		expect(loaded?.stats.keywordConcentration?.size).toBe(2);
		expect(loaded?.stats.keywordConcentration?.get("keyword\u0000keyword-b")).toBe(0.7);
		expect(loaded?.stats.keywordConcentration?.get("keyword\u0000keyword-a")).toBe(0.9);
		expect([...(loaded?.stats.keywordConcentration ?? [])]).toEqual([
			["keyword\u0000keyword-b", 0.7],
			["keyword\u0000keyword-a", 0.9],
		]);

		if (loaded === null) throw new Error("snapshot did not load");

		await store.save(loaded.stats, NOW);
		const written = JSON.parse(readFileSync(join(directory, FILE_NAME), "utf8")) as Record<string, unknown>;
		expect(written.keywordConcentration).toEqual([
			["keyword\u0000keyword-b", 0.7],
			["keyword\u0000keyword-a", 0.9],
		]);
	});
});

describe("recommendation census snapshot bytes", () => {
	test("writes the exact snapshot bytes for an empty census", async () => {
		const stats: RecommendationFeatureStats = {
			totalTitles: 0,
			documentFrequency: new RecommendationDocumentFrequencyBuilder().build(),
			globalMeanRating: 0,
			keywordConcentration: new RecommendationKeywordConcentrationBuilder().build(),
			roleWeights: new Map(),
		};

		await new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).save(stats, NOW);

		expect(readFileSync(join(directory, FILE_NAME), "utf8")).toBe(
			'{"version":1,"generatedAt":1767225600000,"totalTitles":0,"globalMeanRating":0,"documentFrequency":[],"keywordConcentration":[],"roleWeights":[]}',
		);
	});

	test("writes unicode ids byte for byte in the snapshot file", async () => {
		const documentFrequency = new RecommendationDocumentFrequencyBuilder();
		documentFrequency.add("genre", "café", 3);
		documentFrequency.add("keyword", "日本語", 5);
		documentFrequency.add("cast", "🎬director", 2);
		documentFrequency.add("credit", "émigré", 9);
		documentFrequency.add("collection", "☕ collection", 1);
		const keywordConcentration = new RecommendationKeywordConcentrationBuilder();
		keywordConcentration.add("日本語", 0.75);
		const stats: RecommendationFeatureStats = {
			totalTitles: 42,
			documentFrequency: documentFrequency.build(),
			globalMeanRating: 7.125,
			keywordConcentration: keywordConcentration.build(),
			roleWeights: new Map([
				["Réalisateur", 0.875],
				["監督", 0.5],
			]),
		};

		await new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).save(stats, NOW + 1);

		expect(readFileSync(join(directory, FILE_NAME), "utf8")).toBe(
			`{"version":1,"generatedAt":1767225600001,"totalTitles":42,"globalMeanRating":7.125,"documentFrequency":[["genre\\u0000café",3],["keyword\\u0000日本語",5],["cast\\u0000🎬director",2],["credit\\u0000émigré",9],["collection\\u0000☕ collection",1]],"keywordConcentration":[["keyword\\u0000日本語",0.75]],"roleWeights":[["Réalisateur",0.875],["監督",0.5]]}`,
		);
	});

	test("writes escaped ids byte for byte in the snapshot file", async () => {
		const documentFrequency = new RecommendationDocumentFrequencyBuilder();
		documentFrequency.add("genre", 'a"b', 1);
		documentFrequency.add("genre", String.raw`a\b`, 2);
		documentFrequency.add("keyword", "line\nbreak", 3);
		documentFrequency.add("keyword", "tab\there", 4);
		documentFrequency.add("cast", `ctrl${String.fromCharCode(1)}x`, 5);
		documentFrequency.add("cast", `lone${String.fromCharCode(0xd800)}surrogate`, 6);
		const keywordConcentration = new RecommendationKeywordConcentrationBuilder();
		keywordConcentration.add('quo"te', 0.25);
		const stats: RecommendationFeatureStats = {
			totalTitles: 3,
			documentFrequency: documentFrequency.build(),
			globalMeanRating: 5.5,
			keywordConcentration: keywordConcentration.build(),
			roleWeights: new Map([[String.raw`back\slash`, 1]]),
		};

		await new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).save(stats, NOW + 2);

		expect(readFileSync(join(directory, FILE_NAME), "utf8")).toBe(
			`{"version":1,"generatedAt":1767225600002,"totalTitles":3,"globalMeanRating":5.5,"documentFrequency":[["genre\\u0000a\\"b",1],["genre\\u0000a\\\\b",2],["keyword\\u0000line\\nbreak",3],["keyword\\u0000tab\\there",4],["cast\\u0000ctrl\\u0001x",5],["cast\\u0000lone\\ud800surrogate",6]],"keywordConcentration":[["keyword\\u0000quo\\"te",0.25]],"roleWeights":[["back\\\\slash",1]]}`,
		);
	});
});

describe("recommendation census snapshot number formatting", () => {
	test("writes large counts and extreme concentrations with the exact number formatting", async () => {
		const documentFrequency = new RecommendationDocumentFrequencyBuilder();
		documentFrequency.add("genre", "huge", 4294967295);
		documentFrequency.add("genre", "big", 123456789);
		documentFrequency.add("keyword", "many", 999999937);
		const keywordConcentration = new RecommendationKeywordConcentrationBuilder();
		keywordConcentration.add("tiny", 1e-7);
		keywordConcentration.add("third", 0.30000000000000004);
		keywordConcentration.add("huge-conc", 1e21);
		const stats: RecommendationFeatureStats = {
			totalTitles: 123456789,
			documentFrequency: documentFrequency.build(),
			globalMeanRating: 0.30000000000000004,
			keywordConcentration: keywordConcentration.build(),
			roleWeights: new Map([["Director", 0.12345678901234568]]),
		};

		await new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).save(stats, NOW + 3);

		expect(readFileSync(join(directory, FILE_NAME), "utf8")).toBe(
			`{"version":1,"generatedAt":1767225600003,"totalTitles":123456789,"globalMeanRating":0.30000000000000004,"documentFrequency":[["genre\\u0000big",123456789],["genre\\u0000huge",4294967295],["keyword\\u0000many",999999937]],"keywordConcentration":[["keyword\\u0000tiny",1e-7],["keyword\\u0000third",0.30000000000000004],["keyword\\u0000huge-conc",1e+21]],"roleWeights":[["Director",0.12345678901234568]]}`,
		);
	});

	test("separates snapshot pairs across the encode chunk boundary with single commas", async () => {
		const documentFrequency = new RecommendationDocumentFrequencyBuilder();
		for (let index = 0; index < 1030; index += 1) {
			documentFrequency.add("genre", `id-${String(index).padStart(4, "0")}`, 1);
		}
		const stats: RecommendationFeatureStats = {
			totalTitles: 1030,
			documentFrequency: documentFrequency.build(),
			globalMeanRating: 0,
			keywordConcentration: new RecommendationKeywordConcentrationBuilder().build(),
			roleWeights: new Map(),
		};

		await new RecommendationCensusStore({ directory: () => directory, clock: () => NOW }).save(stats, NOW);

		const pairs = Array.from({ length: 1030 }, (_, index) => `["genre\\u0000id-${String(index).padStart(4, "0")}",1]`);
		expect(readFileSync(join(directory, FILE_NAME), "utf8")).toBe(
			`{"version":1,"generatedAt":1767225600000,"totalTitles":1030,"globalMeanRating":0,"documentFrequency":[${pairs.join(",")}],"keywordConcentration":[],"roleWeights":[]}`,
		);
	});
});
