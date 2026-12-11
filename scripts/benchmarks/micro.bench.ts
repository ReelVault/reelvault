/**
 * A/B micro-benchmarks: current implementation vs plausible alternatives.
 *
 * Each pair prints ns/op per variant and a winner. Results here only INFORM
 * changes — swapping an implementation still requires a full verify + an HTTP
 * benchmark before/after (AGENTS: always record before/after, even for "worse").
 */

import { statSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { brotliCompress, constants } from "node:zlib";
import type { MetadataType } from "@reelvault/sdk/common";
import { bench, benchmarkAsync, compare, group, measureAsync, printMicroResults, printTable, suiteArgs, task } from "benchkit";
import { hash as bunHash, CryptoHasher } from "bun";
import { buildJsonResponse } from "@/api/utils/etag.utils";
import { env } from "@/config/env.config";
import { RATE_LIMIT_OVERRIDE_CAP_MULTIPLIER, TUNABLE_RATE_LIMIT_BUCKETS, tunedRouteMax } from "@/config/rate-limit-overrides.utils";
import { resolveWebDistRoot } from "@/config/server/web-dist.utils";
import { systemSettingsStore } from "@/config/system-settings.store";
import { parseSegmentName } from "@/modules/streaming/utils/segment-name.utils";
import type { RecommendationScore } from "@/services/users/recommendations/recommendation-score.utils";
import { buildRecommendationSlate } from "@/services/users/recommendations/recommendation-slate.builder";
import { EventLoopMonitor } from "@/utils/async/event-loop-monitor.utils";
import { deriveSecretKey } from "@/utils/crypto/secret-crypto.utils";
import { suppressWatcherPath } from "@/utils/filesystem/watcher-write-suppression.utils";
import { compressBuffer, negotiateEncoding } from "@/utils/http/compression.utils";
import { getPathname, matchesIfNoneMatch } from "@/utils/http/http.utils";
import { getTrustedOriginPatterns } from "@/utils/http/origin-trust.utils";
import { writeBigramCodes } from "@/utils/media/media-match/bigram.utils";
import { boundedLevenshtein } from "@/utils/media/media-match/fuzzy.matcher";
import { splitToSet, stripDiacritics } from "@/utils/media/media-match/normalize.utils";
import { profilePinFingerprint } from "@/utils/profiles/profile-unlock.utils";
import { parseColonSeparatedSeconds } from "@/utils/time/time.utils";

export const meta = {
	description: "A/B implementation pairs (cache keys, LRU touch, parsers, hashing, compression) — informs, never auto-adopts",
};

const args = suiteArgs();

// ─── Variant implementations ────────────────────────────────────────────────

const SEGMENT_NAME_PATTERN = /seg_(\d+)\.m4s/;

function parseSegmentNameRegex(segmentName: string, segmentDuration: number): { startTime: number; index: number } {
	const match = SEGMENT_NAME_PATTERN.exec(segmentName);
	if (!match) return { startTime: 0, index: 0 };

	const index = Number.parseInt(match[1] ?? "0", 10);

	return { index, startTime: index * segmentDuration };
}

function parseColonCharCode(value: string): number {
	// Manual scan: same result as split+parseFloat, without allocating the array.
	let total = 0;
	let start = 0;
	for (let index = 0; index <= value.length; index++) {
		if (index === value.length || value.charCodeAt(index) === 58) {
			const part = Number.parseFloat(value.slice(start, index));
			if (Number.isNaN(part)) return Number.NaN;

			total = total * 60 + part;
			start = index + 1;
		}
	}

	return total;
}

const WHOLE_NUMBER_PATTERN = /^[1-9][0-9]*$/;

/** The pre-optimization parse-per-call route-override lookup, kept as the A/B baseline. */
function tunedRouteMaxLegacy(name: string, defaultMax: number): number | undefined {
	if (!TUNABLE_RATE_LIMIT_BUCKETS.has(name)) return undefined;

	const raw = systemSettingsStore.get("network.rateLimit.routeOverrides");
	for (const entry of raw
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean)) {
		const [entryName, value] = entry.split("=").map((part) => part.trim());
		if (entryName !== name || !value || !WHOLE_NUMBER_PATTERN.test(value)) continue;

		return Math.min(Number(value), defaultMax * RATE_LIMIT_OVERRIDE_CAP_MULTIPLIER);
	}

	return undefined;
}

/** The pre-optimization stat-per-call web dist resolution, kept as the A/B baseline. */
function resolveWebDistRootUncached(): string | null {
	const configured = env.APP_WEB_DIST?.trim();
	const hasConfigured = configured !== undefined && configured.length > 0;
	const candidate = resolvePath(hasConfigured ? configured : join(process.cwd(), "web"));

	try {
		return statSync(candidate).isDirectory() ? candidate : null;
	} catch {
		return null;
	}
}

// Single pass over a fixed replacement table (Polish + common Latin-1 accents). It must give
// production `stripDiacritics` output for every sample title, so ß stays: NFD keeps it too.
const ACCENT_MAP: Record<string, string> = {
	ą: "a",
	ć: "c",
	ę: "e",
	ń: "n",
	ó: "o",
	ś: "s",
	ź: "z",
	ż: "z",
	Ą: "A",
	Ć: "C",
	Ę: "E",
	Ń: "N",
	Ó: "O",
	Ś: "S",
	Ź: "Z",
	Ż: "Z",
	ä: "a",
	ö: "o",
	ü: "u",
	Ä: "A",
	Ö: "O",
	Ü: "U",
	é: "e",
	è: "e",
	ê: "e",
	É: "E",
	á: "a",
	í: "i",
	ú: "u",
	ñ: "n",
};

function stripDiacriticsMap(value: string): string {
	let result = "";
	for (const char of value) result += ACCENT_MAP[char] ?? char;

	return result;
}

function djb2(value: string): string {
	let hash = 5381;
	for (let i = 0; i < value.length; i++) hash = ((hash * 33) ^ value.charCodeAt(i)) >>> 0;

	return hash.toString(16);
}

function getUrlSample(requestIndex: number): string {
	return `http://127.0.0.1:18472/v1/metadata?limit=24&page=${requestIndex}&fields=id,title${requestIndex % 2 ? "&sort=added" : ""}`;
}

/** Alternative variant only: production quality/level come from `compressBuffer`. */
async function compressBrotliQuality2(input: Buffer): Promise<Buffer> {
	return await new Promise<Buffer>((resolve, reject) => {
		brotliCompress(input, { params: { [constants.BROTLI_PARAM_QUALITY]: 2, [constants.BROTLI_PARAM_LGWIN]: 18 } }, (error, result) => {
			if (error) {
				reject(error);
			} else {
				resolve(result);
			}
		});
	});
}

/** Pre-change negotiateEncoding: Set + split for every header, single token included. */
function negotiateEncodingOld(acceptEncoding: string): "br" | "gzip" | "deflate" | null {
	if (!acceptEncoding) return null;

	const accepted = new Set<string>();
	for (const part of acceptEncoding.split(",")) {
		const [tokenPart, ...params] = part.trim().toLowerCase().split(";");
		const token = tokenPart?.trim() ?? "";
		if (!token) continue;

		const qParam = params.find((param) => param.trim().startsWith("q="));
		const quality = qParam ? Number.parseFloat(qParam.slice(qParam.indexOf("=") + 1)) : 1;
		if (Number.isFinite(quality) && quality > 0) accepted.add(token);
	}

	if (accepted.has("br")) return "br";
	if (accepted.has("gzip")) return "gzip";
	if (accepted.has("deflate")) return "deflate";

	return null;
}

/** Pre-change matchesIfNoneMatch: split every header, single validator included. */
function matchesIfNoneMatchOld(ifNoneMatch: string | null | undefined, etag: string): boolean {
	if (!ifNoneMatch) return false;

	return ifNoneMatch.split(",").some((candidate) => {
		const value = candidate.trim();

		return value === "*" || value === etag || value === `W/${etag}`;
	});
}

function sleepMs(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

function medianOf(values: readonly number[]): number {
	const sorted = values.toSorted((a, b) => a - b);

	return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** One catalog item of the synthetic browse payload; key order is part of the JSON bytes. */
function catalogItem(index: number, overview: string) {
	return {
		id: `meta-${String(index).padStart(7, "0")}`,
		title: `Benchmark Title ${index}`,
		type: index % 8 === 0 ? "tv_show" : "movie",
		releaseDate: `202${index % 5}-0${(index % 9) + 1}-15`,
		overview,
		popularity: (index % 1000) / 10,
	};
}

function buildCatalogPayload(rows: number): string {
	const items = Array.from({ length: rows }, (_, index) =>
		catalogItem(index, "Benchmark overview text for load testing with a realistic length sentence."),
	);

	return JSON.stringify({ page: 1, limit: rows, total: rows, totalPages: 1, data: items });
}

function tokensSplit(value: string): Set<string> {
	const set = new Set<string>();
	for (const token of value.split(" ")) if (token) set.add(token);

	return set;
}

function overlapWith(build: (value: string) => Set<string>, a: string, b: string): number {
	const ta = build(a);
	const tb = build(b);
	if (ta.size === 0 || tb.size === 0) return 0;

	let intersection = 0;
	for (const token of ta) if (tb.has(token)) intersection++;

	return (2 * intersection) / (ta.size + tb.size);
}

console.log(`[micro] A/B implementation comparisons (${args.iterations} iterations per variant)...\n`);

// Representative inputs.
const segmentNames = Array.from({ length: 256 }, (_, i) => `seg_${100000 + i}.m4s`);
const timeStrings = ["00:12:34.567", "01:02:03", "00:00:09.500", "02:45:12.123"];
const titleSamples = [
	"Żółw Łukasz i Święta Graal",
	"The Quick and the Dead: Director's Cut",
	"Östliche Züge fahren übermäßig schnell",
	"Stranger Things 4: The整 Season",
	"Amélie Poulain: Édition Spéciale",
];

// Per-request helpers for PIN-protected profiles, encrypted plugin secrets
// and CORS/auth origin lists — all pure functions of slow-changing inputs.
bench(
	"profilePinFingerprint (1000 calls)",
	() => {
		for (let index = 0; index < 1000; index++) profilePinFingerprint(`pin-hash-${index % 8}`);
	},
	{ warmup: 5, iterations: Math.min(args.iterations, 50) },
);
bench(
	"deriveSecretKey (1000 calls)",
	() => {
		// One process secret in production — the memo is a single slot.
		for (let index = 0; index < 1000; index++) deriveSecretKey("master-secret");
	},
	{ warmup: 5, iterations: Math.min(args.iterations, 50) },
);
task("micro: trusted origin patterns with dynamic origins", async () => {
	systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://bench-one.example", "https://bench-two.example"]);
	try {
		const result = await benchmarkAsync(
			"getTrustedOriginPatterns (1000 calls, dynamic origins set)",
			() => {
				for (let index = 0; index < 1000; index++) getTrustedOriginPatterns();

				return Promise.resolve();
			},
			{ warmup: 5, iterations: Math.min(args.iterations, 50) },
		);
		printMicroResults([result]);
	} finally {
		systemSettingsStore.clearRuntimeValues();
	}

	return { ok: true };
});

// Every compressed JSON response goes through this builder; it must not
// copy the body into a Buffer before zlib or copy the compressed result.
const benchJsonBody = JSON.stringify({
	items: Array.from({ length: 100 }, (_, index) => ({
		id: `meta-${index}`,
		title: `Some Movie ${index}`,
		overview: "Benchmark overview text long enough to resemble a real response payload entry.".repeat(2),
	})),
});
bench(
	"buildJsonResponse (100-item JSON, br)",
	async () => {
		const response = await buildJsonResponse({
			body: benchJsonBody,
			etag: '"bench"',
			cacheControl: "public, max-age=60",
			vary: "Accept-Encoding",
			acceptEncoding: "br",
			ifNoneMatch: null,
		});
		if (response.headers.get("content-encoding") !== "br") throw new Error("not compressed");
	},
	{ warmup: 5, iterations: Math.min(args.iterations, 50) },
);

compare("Cache key: bunHash(str).toString(16) vs raw string key (dedup, filterSignature)", {
	variants: [
		{
			name: "bunHash -> hex key",
			fn: () => {
				let sink = "";
				for (let i = 0; i < 32; i++) sink = bunHash(`${getUrlSample(i)}:cookie:profile`).toString(16);

				return sink;
			},
		},
		{
			name: "raw string key",
			fn: () => {
				let sink = "";
				for (let i = 0; i < 32; i++) sink = `${getUrlSample(i)}:cookie:profile`;

				return sink;
			},
		},
	],
	// Value-changing alternative: the produced keys differ by design.
	batch: 8,
});

compare("MemoryCache hit path: LRU touch (delete+set per get) vs plain Map get", {
	variants: (() => {
		// Both caches pre-built — only the HIT path is measured.
		const touched = new Map<string, { value: number }>();
		const plain = new Map<string, { value: number }>();
		for (let i = 0; i < 64; i++) {
			touched.set(`k${i}`, { value: i });
			plain.set(`k${i}`, { value: i });
		}

		return [
			{
				name: "Map delete+set touch",
				fn: () => {
					let hits = 0;
					for (let r = 0; r < 16; r++) {
						for (let i = 0; i < 64; i++) {
							const key = `k${i}`;
							const entry = touched.get(key);
							if (entry) {
								hits++;
								touched.delete(key);
								touched.set(key, entry);
							}
						}
					}

					return hits;
				},
			},
			{
				name: "plain Map get",
				fn: () => {
					let hits = 0;
					for (let r = 0; r < 16; r++) {
						for (let i = 0; i < 64; i++) {
							if (plain.get(`k${i}`)) hits++;
						}
					}

					return hits;
				},
			},
		];
	})(),
	iterations: 50,
	batch: 4,
	equal: (a, b) => a === b,
});

compare("parseSegmentName: regex match vs slice+parseInt (per segment request)", {
	variants: [
		{
			name: "regex match",
			fn: () => {
				let sink = 0;
				for (const name of segmentNames) sink += parseSegmentNameRegex(name, 4).startTime;

				return sink;
			},
		},
		{
			name: "slice+parseInt",
			fn: () => {
				let sink = 0;
				for (const name of segmentNames) sink += parseSegmentName(name, 4).startTime;

				return sink;
			},
		},
	],
	batch: 4,
	equal: (a, b) => a === b,
});

compare("parseColonSeparatedSeconds: split+parseFloat vs charCode parser (H:MM:SS.mmm)", {
	variants: [
		{
			name: "split+parseFloat",
			fn: () => {
				let sink = 0;
				for (const value of timeStrings) sink += parseColonSeparatedSeconds(value);

				return sink;
			},
		},
		{
			name: "charCode manual",
			fn: () => {
				let sink = 0;
				for (const value of timeStrings) sink += parseColonCharCode(value);

				return sink;
			},
		},
	],
	batch: 64,
	equal: (a, b) => a === b,
});

compare(String.raw`stripDiacritics: NFD + /\p{M}/gu vs single-pass accent map (search path)`, {
	variants: [
		{ name: String.raw`NFD + \p{M}`, fn: () => titleSamples.map((title) => stripDiacritics(title)).join("|") },
		{ name: "single-pass map", fn: () => titleSamples.map((title) => stripDiacriticsMap(title)).join("|") },
	],
	batch: 32,
	equal: (a, b) => a === b,
});

compare("ETag/dedup hash: bunHash vs djb2 vs SHA-256 (bun:crypto)", {
	variants: [
		{
			name: "bunHash (wyhash)",
			fn: () => {
				let sink = "";
				for (let i = 0; i < 16; i++) sink = bunHash(getUrlSample(i)).toString(16);

				return sink;
			},
		},
		{
			name: "djb2 manual",
			fn: () => {
				let sink = "";
				for (let i = 0; i < 16; i++) sink = djb2(getUrlSample(i));

				return sink;
			},
		},
		{
			name: "SHA-256 (CryptoHasher)",
			fn: () => {
				let sink = "";
				for (let i = 0; i < 16; i++) {
					const hasher = new CryptoHasher("sha256");
					hasher.update(getUrlSample(i));
					sink = hasher.digest("hex");
				}

				return sink;
			},
		},
	],
	// Value-changing alternative: every hash produces different digests.
	batch: 16,
});

compare("getPathname: slice parser vs new URL().pathname (hot request path)", {
	variants: [
		{
			name: "slice parser",
			fn: () => {
				let sink = "";
				for (let i = 0; i < 64; i++) sink = getPathname(getUrlSample(i));

				return sink;
			},
		},
		{
			name: "new URL().pathname",
			fn: () => {
				let sink = "";
				for (let i = 0; i < 64; i++) sink = new URL(getUrlSample(i)).pathname;

				return sink;
			},
		},
	],
	batch: 8,
	equal: (a, b) => a === b,
});

// ─── Request-path caches (rate-limit overrides, web dist root) ───────────
// The overrides comparison needs a realistic configured value; the
// trusted-origin task above clears all runtime values, so set it here —
// units execute in registration order.
task("micro: set route overrides for the cache comparison", () => {
	systemSettingsStore.setRuntimeValue("network.rateLimit.routeOverrides", "admin-analytics=120,admin-workers-list=200,subtitle-content=60");

	return { ok: true };
});

group("Request-path caches (per call)", () => {
	compare("tunedRouteMax: parse per call vs revision-cached map (rate-limited route)", {
		variants: [
			{ name: "parse per call", fn: () => tunedRouteMaxLegacy("admin-workers-list", 100) },
			{ name: "revision-cached", fn: () => tunedRouteMax("admin-workers-list", 100) },
		],
		batch: 256,
		equal: (a, b) => a === b,
	});

	compare("resolveWebDistRoot: statSync per call vs cached per path (static request)", {
		variants: [
			{ name: "statSync per call", fn: () => resolveWebDistRootUncached() },
			{ name: "cached per path", fn: () => resolveWebDistRoot() },
		],
		batch: 64,
		equal: (a, b) => a === b,
	});
});

// ─── Matching: bounded edit distance (per pair, in the ranking hot path) ──
const levenshteinSamples = Array.from({ length: 64 }, (_, i) => ({
	a: `benchmark title number ${i}`,
	b: `benchmark tittle number ${i + 1}`,
}));
group("Matching (sync, per call)", () => {
	bench(
		"boundedLevenshtein x64 pairs",
		() => {
			let sink = 0;
			for (const { a, b } of levenshteinSamples) sink += boundedLevenshtein(a, b, 4) ?? 0;

			return sink;
		},
		{ iterations: args.iterations },
	);
});

// ─── Matching primitives (title bigram Dice & token overlap) ─────────────
const matchPairs = Array.from({ length: 32 }, (_, i) => ({
	a: `benchmark odyssey ${i % 7}${i % 3 === 0 ? " the sequel" : ""}`,
	b: `benchmark oddyssey ${i % 7}${i % 3 === 1 ? " part 2" : ""}`,
}));
const whitespaceAll = /\s+/g;
const bigramsString = (value: string): string[] => {
	const collapsed = value.replaceAll(whitespaceAll, "");
	if (collapsed.length < 2) return collapsed ? [collapsed] : [];

	const out: string[] = [];
	for (let i = 0; i < collapsed.length - 1; i++) out.push(collapsed.slice(i, i + 2));

	return out;
};
const diceString = (a: string, b: string): number => {
	const ba = bigramsString(a);
	const bb = bigramsString(b);
	if (ba.length === 0 || bb.length === 0) return 0;

	const remaining = new Map<string, number>();
	for (const g of bb) remaining.set(g, (remaining.get(g) ?? 0) + 1);

	let matches = 0;
	for (const g of ba) {
		const c = remaining.get(g) ?? 0;
		if (c > 0) {
			matches++;
			remaining.set(g, c - 1);
		}
	}

	return (2 * matches) / (ba.length + bb.length);
};

const codesA: number[] = [];
const codesB: number[] = [];
const freqScratch = new Map<number, number>();
const diceNumeric = (a: string, b: string): number => {
	writeBigramCodes(a, codesA);
	writeBigramCodes(b, codesB);
	if (codesA.length === 0 || codesB.length === 0) return 0;

	freqScratch.clear();
	for (const g of codesB) freqScratch.set(g, (freqScratch.get(g) ?? 0) + 1);

	let matches = 0;
	for (const g of codesA) {
		const c = freqScratch.get(g) ?? 0;
		if (c > 0) {
			matches++;
			freqScratch.set(g, c - 1);
		}
	}

	return (2 * matches) / (codesA.length + codesB.length);
};

compare("Title bigram Dice: string bigrams+Map vs numeric codes+reused Map", {
	variants: [
		{
			name: "string bigrams",
			fn: () => {
				let sink = 0;
				for (const { a, b } of matchPairs) sink += diceString(a, b);

				return sink;
			},
		},
		{
			name: "numeric codes (reused)",
			fn: () => {
				let sink = 0;
				for (const { a, b } of matchPairs) sink += diceNumeric(a, b);

				return sink;
			},
		},
	],
	batch: 8,
	equal: (a, b) => a === b,
});

const HASH_SIZE = 256;
const HASH_MASK = HASH_SIZE - 1;
const hashKeys = new Int32Array(HASH_SIZE);
const hashCounts = new Int32Array(HASH_SIZE);
const hashUsed = new Uint8Array(HASH_SIZE);
const hashIndex = (code: number): number => (Math.imul(code, 2654435761) >>> 0) & HASH_MASK;
const hashInsert = (code: number): void => {
	let i = hashIndex(code);
	for (;;) {
		if ((hashUsed[i] ?? 0) === 0) {
			hashUsed[i] = 1;
			hashKeys[i] = code;
			hashCounts[i] = 1;

			return;
		}

		if ((hashKeys[i] ?? 0) === code) {
			hashCounts[i] = (hashCounts[i] ?? 0) + 1;

			return;
		}

		i = (i + 1) & HASH_MASK;
	}
};
const hashConsume = (code: number): boolean => {
	let i = hashIndex(code);
	for (;;) {
		if ((hashUsed[i] ?? 0) === 0) return false;

		if ((hashKeys[i] ?? 0) === code) {
			const count = hashCounts[i] ?? 0;
			if (count <= 0) return false;

			hashCounts[i] = count - 1;

			return true;
		}

		i = (i + 1) & HASH_MASK;
	}
};
const diceOpenAddressed = (a: string, b: string): number => {
	writeBigramCodes(a, codesA);
	writeBigramCodes(b, codesB);
	if (codesA.length === 0 || codesB.length === 0) return 0;

	hashUsed.fill(0);
	for (const code of codesB) hashInsert(code);

	let matches = 0;
	for (const code of codesA) if (hashConsume(code)) matches++;

	return (2 * matches) / (codesA.length + codesB.length);
};

compare("Title bigram Dice: reused Map vs open-addressing Int32Array", {
	variants: [
		{
			name: "reused Map<number>",
			fn: () => {
				let sink = 0;
				for (const { a, b } of matchPairs) sink += diceNumeric(a, b);

				return sink;
			},
		},
		{
			name: "open-addressing Int32Array",
			fn: () => {
				let sink = 0;
				for (const { a, b } of matchPairs) sink += diceOpenAddressed(a, b);

				return sink;
			},
		},
	],
	batch: 8,
	equal: (a, b) => a === b,
});

compare("Title token overlap: split(' ')+Set vs manual scan+Set", {
	variants: [
		{
			name: "split(' ')",
			fn: () => {
				let sink = 0;
				for (const { a, b } of matchPairs) sink += overlapWith(tokensSplit, a, b);

				return sink;
			},
		},
		{
			name: "manual scan",
			fn: () => {
				let sink = 0;
				for (const { a, b } of matchPairs) sink += overlapWith(splitToSet, a, b);

				return sink;
			},
		},
	],
	batch: 8,
	equal: (a, b) => a === b,
});

// Every image, HLS segment and cached-JSON response is a Response, so the
// compression middleware's cheap guards must run BEFORE the Accept-Encoding
// parse — otherwise the parse is paid for a body that is never compressed.
const guardCases: Array<{ header: string; isResponse: boolean }> = [
	{ header: "br", isResponse: true },
	{ header: "gzip, deflate, br", isResponse: true },
	{ header: "br;q=0, gzip", isResponse: true },
	{ header: "", isResponse: true },
];
compare("compression guard: parse-then-skip vs skip-then-parse (Response path)", {
	variants: [
		{
			name: "parse then skip",
			fn: () => {
				let sink = 0;
				for (const bodyCase of guardCases) {
					const encoding = negotiateEncoding(bodyCase.header);
					if (!encoding) {
						sink++;
						continue;
					}

					if (bodyCase.isResponse) sink++;
				}

				return sink;
			},
		},
		{
			name: "skip then parse",
			fn: () => {
				let sink = 0;
				for (const bodyCase of guardCases) {
					if (bodyCase.isResponse) {
						sink++;
						continue;
					}

					if (!negotiateEncoding(bodyCase.header)) sink++;
				}

				return sink;
			},
		},
	],
	batch: 32,
	equal: (a, b) => a === b,
});

const encodingHeaders = ["br", "gzip", "gzip, deflate, br", "br;q=0, gzip", "*", "identity", "x-gzip", "BR", ""];
compare("negotiateEncoding: full parser vs single-token fast path", {
	variants: [
		{
			name: "full parser",
			fn: () => encodingHeaders.map((header) => negotiateEncodingOld(header) ?? "-").join(","),
		},
		{
			name: "single-token fast path",
			fn: () => encodingHeaders.map((header) => negotiateEncoding(header) ?? "-").join(","),
		},
	],
	batch: 16,
	equal: (a, b) => a === b,
});

const browserEncodingHeaders = ["gzip, deflate, br, zstd", "gzip, deflate, br", "gzip, deflate"];
compare("negotiateEncoding (browser multi-token header): parser per request vs bounded LRU memo", {
	variants: [
		{
			name: "parser per request (before)",
			fn: () => browserEncodingHeaders.map((header) => negotiateEncodingOld(header) ?? "-").join(","),
		},
		{
			name: "bounded LRU memo (shipped)",
			fn: () => browserEncodingHeaders.map((header) => negotiateEncoding(header) ?? "-").join(","),
		},
	],
	batch: 16,
	equal: (a, b) => a === b,
});

const conditionalHeaders = ['"abc"', 'W/"abc"', "*", '"abc", "def"', null, '"other"'];
compare("matchesIfNoneMatch: split list vs single-validator fast path", {
	variants: [
		{
			name: "split list",
			fn: () => {
				let sink = 0;
				for (const header of conditionalHeaders) if (matchesIfNoneMatchOld(header, '"abc"')) sink++;

				return sink;
			},
		},
		{
			name: "fast path",
			fn: () => {
				let sink = 0;
				for (const header of conditionalHeaders) if (matchesIfNoneMatch(header, '"abc"')) sink++;

				return sink;
			},
		},
	],
	batch: 32,
	equal: (a, b) => a === b,
});

// Once the suppression map is full, a prune per write rescans every entry.
// Measures the steady-state cost of a burst that stays inside one TTL.
bench(
	"watcher suppression: 20k writes inside one TTL",
	() => {
		for (let index = 0; index < 20_000; index++) suppressWatcherPath(`/media/bench/path-${index}`, 60_000);
	},
	{ warmup: 1, iterations: 15 },
);

// ─── Compression A/B (async) — kept as a task: the small-payload measures
// run in parallel (Promise.all), which bench units cannot express. ───────
task("micro: compression (per compress call)", async () => {
	const payload = Buffer.from(buildCatalogPayload(24));
	console.log(`\n[micro] compression A/B on a realistic 24-item catalog payload (${(payload.length / 1024).toFixed(1)} KB raw)...\n`);
	const br4 = await compressBuffer(payload, "br");
	const br2 = await compressBrotliQuality2(payload);
	const gz1 = await compressBuffer(payload, "gzip");
	console.log(
		`  sizes: br-q4 ${(br4.length / 1024).toFixed(1)}KB, br-q2 ${(br2.length / 1024).toFixed(1)}KB, gzip-1 ${(gz1.length / 1024).toFixed(1)}KB\n`,
	);

	const compressionResults = [
		await measureAsync("brotli quality 4 (current)", () => compressBuffer(payload, "br"), { iterations: args.iterations }),
		await measureAsync("brotli quality 2", () => compressBrotliQuality2(payload), { iterations: args.iterations }),
		await measureAsync("gzip level 1 (current)", () => compressBuffer(payload, "gzip"), { iterations: args.iterations }),
	];

	// ─── Large-payload compression A/B (details-view class, ~200 KB) ───────
	// The small 24-item payload above barely crosses the 1 KB compression
	// threshold; detail-page aggregations produce 100 KB+ JSON where the
	// per-request compress cost is the dominant CPU term.
	const largeItems = Array.from({ length: 400 }, (_item, index) => ({
		...catalogItem(index, "Benchmark overview text for load testing with a realistic length sentence.".repeat(4)),
		genres: ["Action", "Adventure", "Sci-Fi", "Drama"],
		cast: Array.from({ length: 12 }, (_person, castIndex) => ({
			name: `Person ${index}-${castIndex}`,
			character: `Character ${castIndex}`,
		})),
		episodes:
			index % 8 === 0
				? Array.from({ length: 24 }, (_episode, episodeIndex) => ({
						id: `ep-${index}-${episodeIndex}`,
						title: `Episode ${episodeIndex}`,
						overview: "Episode overview text long enough to resemble a real payload entry.",
					}))
				: undefined,
		mediaFiles: Array.from({ length: 3 }, (_, fileIndex) => ({ id: `mf-${index}-${fileIndex}`, durationSeconds: 3600 + fileIndex })),
	}));
	const largePayload = Buffer.from(JSON.stringify({ data: largeItems }));
	console.log(`\n[micro] compression A/B on a large details-view-class payload (${(largePayload.length / 1024).toFixed(0)} KB raw)...\n`);
	const largeBr4 = await compressBuffer(largePayload, "br");
	const largeBr2 = await compressBrotliQuality2(largePayload);
	const largeGz1 = await compressBuffer(largePayload, "gzip");
	console.log(
		`  sizes: br-q4 ${(largeBr4.length / 1024).toFixed(0)}KB, br-q2 ${(largeBr2.length / 1024).toFixed(0)}KB, gzip-1 ${(largeGz1.length / 1024).toFixed(0)}KB\n`,
	);

	compressionResults.push(
		...(await Promise.all([
			measureAsync("large payload: brotli q4 (current)", () => compressBuffer(largePayload, "br"), {
				iterations: Math.max(10, Math.floor(args.iterations / 5)),
			}),
			measureAsync("large payload: brotli q2", () => compressBrotliQuality2(largePayload), {
				iterations: Math.max(10, Math.floor(args.iterations / 5)),
			}),
			measureAsync("large payload: gzip level 1", () => compressBuffer(largePayload, "gzip"), {
				iterations: Math.max(10, Math.floor(args.iterations / 5)),
			}),
		])),
	);

	printMicroResults(compressionResults, "Compression (async, per compress call)");
	console.log("\n[micro] done — adopt a winner only with a full verify + HTTP before/after.");
});

// ─── Idle timer cost ─────────────────────────────────────────────────────
// SystemResourcesService's EventLoopMonitor ticks for the whole process
// lifetime, so its cadence sets a floor on idle timer wakeups. Measures CPU
// time spent in an otherwise-idle event loop per interval.
task("micro: event-loop monitor idle CPU (100ms vs 1000ms interval)", async () => {
	const windowMs = 2000;
	const rounds = 3;
	const sample = async (intervalMs: number): Promise<number> => {
		const monitor = new EventLoopMonitor(intervalMs);
		const before = process.cpuUsage();
		await sleepMs(windowMs);
		const delta = process.cpuUsage(before);
		monitor.stop();

		return (delta.user + delta.system) / 1000;
	};
	const at100: number[] = [];
	const at1000: number[] = [];
	for (let round = 0; round < rounds; round++) {
		at100.push(await sample(100));
		at1000.push(await sample(1000));
	}

	printTable(
		`Event-loop monitor idle CPU @ ${windowMs}ms window (median of ${rounds})`,
		["interval", "wakeups/s", "CPU ms"],
		[
			["100ms", "10", medianOf(at100).toFixed(2)],
			["1000ms", "1", medianOf(at1000).toFixed(2)],
		],
	);

	return { ok: true };
});

// ─── Vary header merge ───────────────────────────────────────────────────
// Every response merges its Vary fields; the legacy form splits and rebuilds
// even when there is nothing to merge.
function legacyMergeVary(existing: unknown, required: string): string {
	const fields: string[] = [];
	const seen = new Set<string>();

	for (const source of [existing, required]) {
		if (typeof source !== "string") continue;
		for (const part of source.split(",")) {
			const field = part.trim();
			if (!field) continue;

			const key = field.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			fields.push(field);
		}
	}

	return fields.join(", ");
}

// Both variants are local, so the comparison isolates the algorithm and not
// the cross-module call overhead every imported function pays.
const MERGED_VARY_CACHE_LIMIT = 32;
const mergedVaryCache = new Map<string, string>();
function fastMergeVary(existing: unknown, required: string): string {
	if (existing === undefined || existing === null || existing === "") return required;
	if (existing === required) return existing;
	if (typeof existing !== "string") return required;

	const cacheKey = `${existing}\u0000${required}`;
	const cached = mergedVaryCache.get(cacheKey);
	if (cached !== undefined) return cached;

	const fields: string[] = [];
	const seen = new Set<string>();

	for (const source of [existing, required]) {
		for (const part of source.split(",")) {
			const field = part.trim();
			if (!field) continue;

			const key = field.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			fields.push(field);
		}
	}

	const merged = fields.join(", ");
	if (mergedVaryCache.size >= MERGED_VARY_CACHE_LIMIT) mergedVaryCache.clear();
	mergedVaryCache.set(cacheKey, merged);

	return merged;
}

for (const [name, existing, required] of [
	["mergeVary: empty header + Accept-Encoding", undefined, "Accept-Encoding"],
	["mergeVary: Origin + Accept-Encoding, Cookie", "Origin", "Accept-Encoding, Cookie"],
	["mergeVary: already merged (idempotent)", "Accept-Encoding, Cookie, Origin", "Accept-Encoding, Cookie"],
	["mergeVary: exactly equal (repeated merge)", "Accept-Encoding, Cookie", "Accept-Encoding, Cookie"],
] as const) {
	compare(name, {
		variants: {
			legacy: () => legacyMergeVary(existing, required),
			fast: () => fastMergeVary(existing, required),
		},
		equal: (a, b) => a === b,
	});
}

// ─── Recommendation slate (MMR) ─────────────────────────────────────────
// The greedy rerank runs once per Discover snapshot build: a large candidate
// pool and a short slate is the shape that made the per-round pair lookups
// dominate the profile.
function slateCandidate(index: number): RecommendationScore {
	const weights = new Map<string, number>();
	let sum = 0;
	for (let feature = 0; feature < 8 + (index % 40); feature++) {
		const weight = (((index * 31 + feature * 17) % 100) / 100 + 0.01) * 1.5;
		weights.set(`genre\u0000g${(index * 7 + feature * 13) % 40}`, weight);
		sum += weight * weight;
	}
	const norm = Math.sqrt(sum);

	return {
		candidate: {
			id: `meta-${String(index).padStart(6, "0")}`,
			type: index % 3 === 0 ? "tv_show" : "movie",
			popularity: (index * 37) % 1000,
			releaseDate: `20${10 + (index % 20)}-01-01`,
			createdAt: null,
			latestMediaCreatedAt: null,
			ratingValue: null,
			ratingVotes: null,
		},
		vector: { metadataId: `m${index}`, weights, norm, features: new Map() },
		score: ((index * 977) % 10000) / 10000,
		qualifies: true,
		profileSimilarity: 0,
		seedSimilarity: 0,
		maxSeedSimilarity: 0,
		topSeedId: index % 5 === 0 ? `seed-${index % 25}` : null,
		negativeSimilarity: 0,
		quality: 0,
		freshness: 0,
		era: 0,
		typeAffinity: 0,
		specificScore: 0,
		themeCount: 0,
		strongThemeCount: 0,
		bestThemeSpecificity: 0,
		castEvidence: 0,
		sharedGenres: 0,
		primaryGenreId: `g${index % 12}`,
		primaryGenreLabel: null,
		collectionIds: index % 9 === 0 ? [`collection-${index % 4}`] : [],
		creatorIds: index % 4 === 0 ? [`person-${index % 60}`] : [],
	};
}

const slateQualified = Array.from({ length: 300 }, (_, index) => slateCandidate(index));
const slateTypeShare: Record<MetadataType, number> = { movie: 0.6, tv_show: 0.4 };

group("Recommendation slate (per build)", () => {
	bench("buildRecommendationSlate (300 candidates, limit 12)", () =>
		buildRecommendationSlate(slateQualified, [], 12, slateTypeShare, { minimumItems: 8 }),
	);
});
