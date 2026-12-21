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

import type { DiscoverResponse, MetadataType, MetadataWithRelation, Permission } from "@reelvault/sdk/common";
import {
	bench,
	benchmarkAsync,
	compare,
	fmtMs,
	group,
	measureAsync,
	metric,
	printMicroResults,
	printTable,
	suiteArgs,
	summarizeLatencies,
	task,
} from "benchkit";
import { CryptoHasher, hash as bunHash } from "bun";

import { buildJsonResponse } from "@/api/utils/etag.utils";
import { env } from "@/config/env.config";
import { RATE_LIMIT_OVERRIDE_CAP_MULTIPLIER, TUNABLE_RATE_LIMIT_BUCKETS, tunedRouteMax } from "@/config/rate-limit-overrides.utils";
import { resolveWebDistRoot } from "@/config/server/web-dist.utils";
import { systemSettingsStore } from "@/config/system-settings.store";
import { parseSegmentName } from "@/modules/streaming/utils/segment-name.utils";
import type { HistoryExportRow } from "@/repositories/users/watched-history/history-export.reader";
import { getNavigation, getPermissions, getProfilePermissions } from "@/services/auth/permissions/permission.service";
import { DISCOVER_SNAPSHOT_VERSION } from "@/services/users/discover/discover-snapshot.types";
import { HISTORY_EXPORT_CSV_HEADER } from "@/services/users/history/history-export.service";
import type { RecommendationScore } from "@/services/users/recommendations/recommendation-score.utils";
import { buildRecommendationSlate } from "@/services/users/recommendations/recommendation-slate.builder";
import { deepFreeze } from "@/system/extensions/plugin.object.utils";
import { unique } from "@/utils/array/array.utils";
import { EventLoopMonitor } from "@/utils/async/event-loop-monitor.utils";
import { createHash } from "@/utils/crypto/crypto.utils";
import { deriveSecretKey } from "@/utils/crypto/secret-crypto.utils";
import { suppressWatcherPath } from "@/utils/filesystem/watcher-write-suppression.utils";
import { compressBuffer, negotiateEncoding } from "@/utils/http/compression.utils";
import { getPathname, matchesIfNoneMatch } from "@/utils/http/http.utils";
import { getTrustedOriginPatterns } from "@/utils/http/origin-trust.utils";
import { bigramDice, writeBigramCodes } from "@/utils/media/media-match/bigram.utils";
import { boundedLevenshtein } from "@/utils/media/media-match/fuzzy.matcher";
import { splitToSet, stripDiacritics } from "@/utils/media/media-match/normalize.utils";
import { prepareSearchNeedle, titleSearchRelevancePrepared } from "@/utils/media/media-match/search-relevance.utils";
import { profilePinFingerprint } from "@/utils/profiles/profile-unlock.utils";
import { cosineSimilarity, type RecommendationVector } from "@/utils/recommendation/recommendation-feature.utils";
import { toCsvLine } from "@/utils/text/csv.utils";
import { parseColonSeparatedSeconds } from "@/utils/time/time.utils";
import { isRecord } from "@/utils/types/type.utils";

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

// ─── MemoryCache lookup result shape ──────────────────────────────────────
// Local copies of the shipped lookup hit path (Map fetch, expiry check,
// intrusive LRU touch) differing only in the result shape: a fresh
// { hit, value } union per call (shipped) vs returning the stored entry
// itself. Keys rotate over a 10,000-entry cache so no single-key site can
// const-fold the pattern away. Stats counters are omitted: incrementing
// them is not the allocation under test.
interface LookupBenchEntry {
	key: string;
	value: number;
	expiresAt: number;
	previous: LookupBenchEntry | null;
	next: LookupBenchEntry | null;
}

class LookupBenchCache {
	private readonly cache = new Map<string, LookupBenchEntry>();
	private head: LookupBenchEntry | null = null;
	private tail: LookupBenchEntry | null = null;

	constructor(entries: ReadonlyArray<readonly [string, number]>, expiresAt: number) {
		for (const [key, value] of entries) this.append({ key, value, expiresAt, previous: null, next: null });
	}

	getUnion(key: string): number | null {
		const result = this.lookupUnion(key);

		return result.hit ? result.value : null;
	}

	getEntry(key: string): number | null {
		const entry = this.lookupEntry(key);

		return entry ? entry.value : null;
	}

	keys(): string[] {
		const keys: string[] = [];
		for (let entry = this.head; entry; entry = entry.next) keys.push(entry.key);

		return keys;
	}

	private lookupUnion(key: string): { hit: false } | { hit: true; value: number } {
		const entry = this.cache.get(key);
		if (!entry) return { hit: false };

		if (this.dropIfExpired(key, entry)) return { hit: false };

		this.touch(entry);

		return { hit: true, value: entry.value };
	}

	private lookupEntry(key: string): LookupBenchEntry | undefined {
		const entry = this.cache.get(key);
		if (!entry) return undefined;

		if (this.dropIfExpired(key, entry)) return undefined;

		this.touch(entry);

		return entry;
	}

	private dropIfExpired(key: string, entry: LookupBenchEntry): boolean {
		if (!this.isExpired(entry)) return false;

		this.unlink(entry);
		this.cache.delete(key);

		return true;
	}

	private isExpired(entry: LookupBenchEntry, now = Date.now()): boolean {
		return entry.expiresAt !== Number.POSITIVE_INFINITY && now > entry.expiresAt;
	}

	private touch(entry: LookupBenchEntry): void {
		if (entry === this.tail) return;

		this.unlink(entry);
		this.append(entry);
	}

	private unlink(entry: LookupBenchEntry): void {
		if (entry.previous) entry.previous.next = entry.next;
		else this.head = entry.next;
		if (entry.next) entry.next.previous = entry.previous;
		else this.tail = entry.previous;
		entry.previous = null;
		entry.next = null;
	}

	private append(entry: LookupBenchEntry): void {
		entry.previous = this.tail;
		entry.next = null;
		if (this.tail) this.tail.next = entry;
		else this.head = entry;
		this.tail = entry;
		this.cache.set(entry.key, entry);
	}
}

const LOOKUP_BENCH_KEYS = Array.from({ length: 10_000 }, (_, index) => `bench-lookup-key-${index}`);

compare("MemoryCache.lookup: union result object vs direct entry (10k entries, rotating keys)", {
	variants: (() => {
		const entries: Array<readonly [string, number]> = LOOKUP_BENCH_KEYS.map((key, index) => [key, index] as const);
		const expiresAt = Date.now() + 300_000;
		const unionCache = new LookupBenchCache(entries, expiresAt);
		const entryCache = new LookupBenchCache(entries, expiresAt);
		if (unionCache.keys().length !== LOOKUP_BENCH_KEYS.length || entryCache.keys().length !== LOOKUP_BENCH_KEYS.length)
			throw new Error("lookup bench caches must hold every key");
		let unionCursor = 0;
		let entryCursor = 0;

		return [
			{
				name: "union {hit,value} (before)",
				fn: () => {
					const key = LOOKUP_BENCH_KEYS[unionCursor] ?? "";
					unionCursor = unionCursor + 1 === LOOKUP_BENCH_KEYS.length ? 0 : unionCursor + 1;

					return unionCache.getUnion(key) ?? -1;
				},
			},
			{
				name: "direct entry (after)",
				fn: () => {
					const key = LOOKUP_BENCH_KEYS[entryCursor] ?? "";
					entryCursor = entryCursor + 1 === LOOKUP_BENCH_KEYS.length ? 0 : entryCursor + 1;

					return entryCache.getEntry(key) ?? -1;
				},
			},
		];
	})(),
	iterations: 100,
	batch: 2_000,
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

// `unique` dedupes id lists on request paths (pages, bulk ids, field lists).
const uniqueIds = Array.from({ length: 10_000 }, (_, index) => `id-${index % 9_000}`);
compare("unique: spread of a Set vs one-pass Set loop (10k ids, 10% dups)", {
	variants: [
		{ name: "spread (before)", fn: () => [...new Set(uniqueIds)] },
		{ name: "one-pass loop (shipped)", fn: () => unique(uniqueIds) },
	],
	batch: 4,
	equal: (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => value === b[index]),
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

// Local copies of the pre-change (two Array.from rows, full width) and shipped
// (scratch Int32Array rows, banded to |i-j| <= maxDistance, target codes
// precomputed once) kernels, so the comparison isolates the algorithm.
function boundedLevenshteinLegacyRow(v0: number[], v1: number[], sCharCode: number, t: string, tLen: number): number {
	let rowMinimum = v1[0] ?? 0;
	for (let j = 1; j <= tLen; j++) {
		const substitution = (v0[j - 1] ?? 0) + (sCharCode === t.charCodeAt(j - 1) ? 0 : 1);
		const value = Math.min((v0[j] ?? 0) + 1, (v1[j - 1] ?? 0) + 1, substitution);
		v1[j] = value;
		if (value < rowMinimum) rowMinimum = value;
	}

	return rowMinimum;
}
function boundedLevenshteinLegacy(source: string, target: string, maxDistance: number): number | null {
	if (source === target) return 0;
	if (Math.abs(source.length - target.length) > maxDistance) return null;
	const s = source.length >= target.length ? source : target;
	const t = source.length >= target.length ? target : source;
	const sLen = s.length;
	const tLen = t.length;
	let v0: number[] = Array.from({ length: tLen + 1 });
	let v1: number[] = Array.from({ length: tLen + 1 });
	for (let j = 0; j <= tLen; j++) v0[j] = j;
	for (let i = 1; i <= sLen; i++) {
		v1[0] = i;
		const rowMinimum = boundedLevenshteinLegacyRow(v0, v1, s.charCodeAt(i - 1), t, tLen);
		if (rowMinimum > maxDistance) return null;
		const temp = v0;
		v0 = v1;
		v1 = temp;
	}
	const distance = v0[tLen];

	return distance !== undefined && distance <= maxDistance ? distance : null;
}

let levScratchCapacity = 64;
let levScratchPreviousRow = new Int32Array(levScratchCapacity);
let levScratchCurrentRow = new Int32Array(levScratchCapacity);
let levScratchTargetCodes = new Int32Array(levScratchCapacity);
function ensureLevScratchCapacity(needed: number): void {
	if (needed <= levScratchCapacity) return;
	let capacity = levScratchCapacity;
	while (capacity < needed) capacity <<= 1;
	levScratchCapacity = capacity;
	levScratchPreviousRow = new Int32Array(capacity);
	levScratchCurrentRow = new Int32Array(capacity);
	levScratchTargetCodes = new Int32Array(capacity);
}
function boundedLevenshteinBandedRow(i: number, tLen: number, max: number, sCode: number): number {
	const previous = levScratchPreviousRow;
	const current = levScratchCurrentRow;
	const beyondCap = max + 1;
	const low = Math.max(1, i - max);
	const high = Math.min(tLen, i + max);
	const previousHigh = Math.min(tLen, i - 1 + max);
	if (previousHigh < tLen) previous[previousHigh + 1] = beyondCap;
	current[0] = i;
	if (low > 1) current[low - 1] = beyondCap;
	let rowMinimum = i;
	for (let j = low; j <= high; j++) {
		const cost = sCode === (levScratchTargetCodes[j - 1] ?? -1) ? 0 : 1;
		const substitution = (previous[j - 1] ?? beyondCap) + cost;
		const deletion = (previous[j] ?? beyondCap) + 1;
		const insertion = (current[j - 1] ?? beyondCap) + 1;
		let value = substitution;
		if (deletion < value) value = deletion;
		if (insertion < value) value = insertion;
		current[j] = value;
		if (value < rowMinimum) rowMinimum = value;
	}

	return rowMinimum;
}
function boundedLevenshteinBanded(source: string, target: string, maxDistance: number): number | null {
	if (source === target) return 0;
	if (!(maxDistance >= 0)) return null;
	const max = Math.floor(maxDistance);
	if (Math.abs(source.length - target.length) > max) return null;
	const s = source.length >= target.length ? source : target;
	const t = source.length >= target.length ? target : source;
	const sLen = s.length;
	const tLen = t.length;
	ensureLevScratchCapacity(tLen + 1);
	for (let j = 0; j < tLen; j++) levScratchTargetCodes[j] = t.charCodeAt(j);
	const initialHigh = Math.min(tLen, max);
	for (let j = 0; j <= initialHigh; j++) levScratchPreviousRow[j] = j;
	for (let i = 1; i <= sLen; i++) {
		const rowMinimum = boundedLevenshteinBandedRow(i, tLen, max, s.charCodeAt(i - 1));
		if (rowMinimum > max) return null;
		const temp = levScratchPreviousRow;
		levScratchPreviousRow = levScratchCurrentRow;
		levScratchCurrentRow = temp;
	}
	const distance = levScratchPreviousRow[tLen] ?? Number.POSITIVE_INFINITY;

	return distance <= max ? distance : null;
}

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

	compare("boundedLevenshtein: full-width Array rows vs banded scratch rows (64 pairs)", {
		variants: [
			{
				name: "full-width rows (before)",
				fn: () => {
					let sink = 0;
					for (const { a, b } of levenshteinSamples) sink += boundedLevenshteinLegacy(a, b, 4) ?? 0;

					return sink;
				},
			},
			{
				name: "banded scratch rows (shipped)",
				fn: () => {
					let sink = 0;
					for (const { a, b } of levenshteinSamples) sink += boundedLevenshteinBanded(a, b, 4) ?? 0;

					return sink;
				},
			},
		],
		batch: 8,
		equal: (a, b) => a === b,
	});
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

// JSC A/B for production bigramDice: the probe helpers and epoch table below
// are a local copy of bigram.utils; only the two traversal loops differ
// (for-of iterator protocol vs indexed loads over the plain code arrays).
const DICE_HASH_LOAD_FACTOR = 4;
let diceHashCapacity = 256;
let diceHashKeys = new Int32Array(diceHashCapacity);
let diceHashCounts = new Int32Array(diceHashCapacity);
let diceHashEpochs = new Uint32Array(diceHashCapacity);
let diceHashEpoch = 1;
function diceEnsureHashCapacity(needed: number): void {
	if (needed * DICE_HASH_LOAD_FACTOR <= diceHashCapacity) return;
	let capacity = diceHashCapacity;
	while (capacity < needed * DICE_HASH_LOAD_FACTOR) capacity <<= 1;
	diceHashCapacity = capacity;
	diceHashKeys = new Int32Array(capacity);
	diceHashCounts = new Int32Array(capacity);
	diceHashEpochs = new Uint32Array(capacity);
	diceHashEpoch = 1;
}
function diceNextHashEpoch(): void {
	if (diceHashEpoch === 0xffffffff) {
		diceHashEpochs.fill(0);
		diceHashEpoch = 1;
		return;
	}
	diceHashEpoch += 1;
}
function diceBigramHash(code: number, mask: number): number {
	return (Math.imul(code, 2654435761) >>> 0) & mask;
}
function diceBigramHashInsert(code: number, mask: number): void {
	let index = diceBigramHash(code, mask);
	for (;;) {
		if (diceHashEpochs[index] !== diceHashEpoch) {
			diceHashEpochs[index] = diceHashEpoch;
			diceHashKeys[index] = code;
			diceHashCounts[index] = 1;
			return;
		}
		if (diceHashKeys[index] === code) {
			diceHashCounts[index] = (diceHashCounts[index] ?? 0) + 1;
			return;
		}
		index = (index + 1) & mask;
	}
}
function diceBigramHashConsume(code: number, mask: number): boolean {
	let index = diceBigramHash(code, mask);
	for (;;) {
		if (diceHashEpochs[index] !== diceHashEpoch) return false;
		if (diceHashKeys[index] === code) {
			const count = diceHashCounts[index] ?? 0;
			if (count <= 0) return false;
			diceHashCounts[index] = count - 1;
			return true;
		}
		index = (index + 1) & mask;
	}
}
function bigramDiceForOf(aCodes: readonly number[], bCodes: readonly number[]): number {
	if (aCodes.length === 0 || bCodes.length === 0) return 0;
	diceEnsureHashCapacity(aCodes.length + bCodes.length);
	const mask = diceHashCapacity - 1;
	diceNextHashEpoch();
	for (const code of bCodes) diceBigramHashInsert(code, mask);
	let matches = 0;
	for (const code of aCodes) if (diceBigramHashConsume(code, mask)) matches += 1;
	return (2 * matches) / (aCodes.length + bCodes.length);
}
function diceFillBigramHash(codes: readonly number[], mask: number): void {
	const keys = diceHashKeys;
	const counts = diceHashCounts;
	const epochs = diceHashEpochs;
	const epoch = diceHashEpoch;
	const length = codes.length;
	for (let index = 0; index < length; index++) {
		const code = codes[index] ?? 0;
		let slot = (Math.imul(code, 2654435761) >>> 0) & mask;
		for (;;) {
			if (epochs[slot] !== epoch) {
				epochs[slot] = epoch;
				keys[slot] = code;
				counts[slot] = 1;
				break;
			}
			if (keys[slot] === code) {
				counts[slot] = (counts[slot] ?? 0) + 1;
				break;
			}
			slot = (slot + 1) & mask;
		}
	}
}
function diceConsumeBigramHash(codes: readonly number[], mask: number) {
	const keys = diceHashKeys;
	const counts = diceHashCounts;
	const epochs = diceHashEpochs;
	const epoch = diceHashEpoch;
	const length = codes.length;
	let matches = 0;
	for (let index = 0; index < length; index++) {
		const code = codes[index] ?? 0;
		let slot = (Math.imul(code, 2654435761) >>> 0) & mask;
		for (;;) {
			if (epochs[slot] !== epoch) break;
			if (keys[slot] === code) {
				const count = counts[slot] ?? 0;
				if (count > 0) {
					counts[slot] = count - 1;
					matches += 1;
				}
				break;
			}
			slot = (slot + 1) & mask;
		}
	}
	return matches;
}
function bigramDiceIndexed(aCodes: readonly number[], bCodes: readonly number[]): number {
	const lengthA = aCodes.length;
	const lengthB = bCodes.length;
	if (lengthA === 0 || lengthB === 0) return 0;
	const total = lengthA + lengthB;
	diceEnsureHashCapacity(total);
	const mask = diceHashCapacity - 1;
	diceNextHashEpoch();
	diceFillBigramHash(bCodes, mask);
	const matches = diceConsumeBigramHash(aCodes, mask);
	return (2 * matches) / total;
}
const diceCodePairs = matchPairs.map(({ a, b }) => {
	const aCodes: number[] = [];
	const bCodes: number[] = [];
	writeBigramCodes(a, aCodes);
	writeBigramCodes(b, bCodes);
	return { aCodes, bCodes };
});
compare("Title bigram Dice: for-of loops vs indexed loops", {
	variants: [
		{
			name: "for-of loops",
			fn: () => {
				let sink = 0;
				for (const { aCodes, bCodes } of diceCodePairs) sink += bigramDiceForOf(aCodes, bCodes);
				return sink;
			},
		},
		{
			name: "indexed loops",
			fn: () => {
				let sink = 0;
				for (const { aCodes, bCodes } of diceCodePairs) sink += bigramDiceIndexed(aCodes, bCodes);
				return sink;
			},
		},
	],
	batch: 8,
	equal: (a, b) => a === b,
});

// Regression guard for the `(previous << 16) | code` encoding: the legacy
// multiplication encoder paired with a Map dice (which never truncates to
// Int32) is the pre-fix reference. On ASCII pairs its codes are numerically
// identical to the shipped ones, so the sinks must match exactly; on
// Hangul/emoji pairs the shipped open-addressed dice now matches the
// reference too, where the pre-fix production dice scored 0.
function writeBigramCodesLegacy(value: string, out: number[]): void {
	out.length = 0;
	let previous = -1;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code === 32) continue;
		if (previous >= 0) out.push(previous * 65536 + code);
		previous = code;
	}
	if (out.length === 0 && previous >= 0) out.push(-1 - previous);
}
const legacyCodesA: number[] = [];
const legacyCodesB: number[] = [];
const diceLegacyCodes = (a: string, b: string): number => {
	writeBigramCodesLegacy(a, legacyCodesA);
	writeBigramCodesLegacy(b, legacyCodesB);
	if (legacyCodesA.length === 0 || legacyCodesB.length === 0) return 0;

	freqScratch.clear();
	for (const g of legacyCodesB) freqScratch.set(g, (freqScratch.get(g) ?? 0) + 1);

	let matches = 0;
	for (const g of legacyCodesA) {
		const c = freqScratch.get(g) ?? 0;
		if (c > 0) {
			matches++;
			freqScratch.set(g, c - 1);
		}
	}

	return (2 * matches) / (legacyCodesA.length + legacyCodesB.length);
};
const diceShippedCodes = (a: string, b: string): number => {
	writeBigramCodes(a, codesA);
	writeBigramCodes(b, codesB);

	return bigramDice(codesA, codesB);
};
const bigramUnicodePairs = [
	{ a: "benchmark odyssey", b: "benchmark oddyssey" },
	{ a: "한국 영화 제목 테스트", b: "한국 영화 제목 테스트" },
	{ a: "한국 영화 제목", b: "한국 영화 제목입니다" },
	{ a: "😀😀 movie night", b: "😀😀 movie night" },
	{ a: "😀😀 movie night", b: "😀😀 movie day" },
	{ a: "한국 😀 movie 제목", b: "한국 😀 movie 제목" },
	{ a: "한국 a", b: "한국 b" },
];
compare("Title bigram Dice: legacy multiplication codes vs shipped shift codes (Hangul/emoji)", {
	variants: [
		{
			name: "legacy codes + Map dice",
			fn: () => {
				let sink = 0;
				for (const { a, b } of bigramUnicodePairs) sink += diceLegacyCodes(a, b);

				return sink;
			},
		},
		{
			name: "shipped codes + bigramDice",
			fn: () => {
				let sink = 0;
				for (const { a, b } of bigramUnicodePairs) sink += diceShippedCodes(a, b);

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

// ─── Recommendation cosine (per candidate x seed dot product) ─────────────
// The pre-change kernel iterates the smaller weights Map (iterator protocol
// per call); the shipped kernel reads cached parallel key/value arrays of that
// map with indexed loads, summing in the same insertion order. Vectors are
// L2-normalized (norm 1), 200 features over a 2000-feature vocabulary.
function cosineSimilarityLegacy(left: RecommendationVector, right: RecommendationVector): number {
	if (left.norm === 0 || right.norm === 0) return 0;
	const [small, large] = left.weights.size <= right.weights.size ? [left, right] : [right, left];
	let dot = 0;
	for (const [key, weight] of small.weights) {
		const other = large.weights.get(key);
		if (other !== undefined) dot += weight * other;
	}

	return dot / (left.norm * right.norm);
}
const COSINE_VECTOR_FEATURES = 200;
const COSINE_VOCABULARY = 2000;
const COSINE_KINDS = ["genre", "keyword", "cast", "credit", "collection"];
function cosineBenchVector(offset: number): RecommendationVector {
	const weights = new Map<string, number>();
	let sumSquares = 0;
	for (let feature = 0; feature < COSINE_VECTOR_FEATURES; feature++) {
		const id = (offset + feature * 37) % COSINE_VOCABULARY;
		const weight = (((offset * 31 + feature * 17) % 97) / 97 + 0.05) * 1.5;
		const kind = COSINE_KINDS[id % COSINE_KINDS.length] ?? "keyword";
		weights.set(`${kind}\u0000feature-${id}`, weight);
		sumSquares += weight * weight;
	}
	const norm = Math.sqrt(sumSquares);
	for (const [key, weight] of weights) weights.set(key, weight / norm);

	return { weights, norm: 1 };
}
const cosineCandidates = Array.from({ length: 200 }, (_, index) => cosineBenchVector(index * 13 + 7));
const cosineSeeds = Array.from({ length: 20 }, (_, index) => cosineBenchVector(5000 + index * 29));
function cosineDotProducts(cosine: (left: RecommendationVector, right: RecommendationVector) => number): number {
	let sink = 0;
	for (const candidate of cosineCandidates) {
		for (const seed of cosineSeeds) sink += cosine(candidate, seed);
	}

	return sink;
}
compare("cosineSimilarity: Map iteration vs indexed arrays (200 candidates x 20 seeds, 200 features)", {
	variants: [
		{ name: "Map iteration (before)", fn: () => cosineDotProducts(cosineSimilarityLegacy) },
		{ name: "indexed arrays (shipped)", fn: () => cosineDotProducts(cosineSimilarity) },
	],
	// One timing covers batch x 4000 candidate x seed dot products.
	iterations: 25,
	batch: 5,
	equal: (a, b) => a === b,
});

// ─── FFmpeg stderr tail, worker-pool release, subtitle sniff ─────────────
// Local copies of the pre-/post-change shapes, so the comparison isolates
// the algorithm rather than a cross-module call.
const stderrTailChunks = Array.from({ length: 2000 }, (_, index) => {
	const chunk = new Uint8Array(512);
	chunk.fill(97 + (index % 26));

	return chunk;
});
const STDERR_TAIL_MAX_BYTES = 64 * 1024;

function collectStderrTailShift(): string {
	const chunks: Uint8Array[] = [];
	let retainedBytes = 0;

	for (const value of stderrTailChunks) {
		chunks.push(value);
		retainedBytes += value.byteLength;
		while (retainedBytes > STDERR_TAIL_MAX_BYTES && chunks.length > 1) {
			const dropped = chunks.shift();
			if (dropped === undefined) break;

			retainedBytes -= dropped.byteLength;
		}
	}

	const decoder = new TextDecoder();
	const parts: string[] = [];
	for (const chunk of chunks) parts.push(decoder.decode(chunk, { stream: true }));
	parts.push(decoder.decode());

	return parts.join("");
}

function collectStderrTailHeadIndex(): string {
	const chunks: Uint8Array[] = [];
	let head = 0;
	let retainedBytes = 0;

	for (const value of stderrTailChunks) {
		chunks.push(value);
		retainedBytes += value.byteLength;
		while (retainedBytes > STDERR_TAIL_MAX_BYTES && chunks.length - head > 1) {
			const dropped = chunks[head];
			if (dropped === undefined) break;

			head++;
			retainedBytes -= dropped.byteLength;
			if (head >= 512 && head * 2 >= chunks.length) {
				chunks.splice(0, head);
				head = 0;
			}
		}
	}

	const decoder = new TextDecoder();
	const parts: string[] = [];
	for (let index = head; index < chunks.length; index++) {
		const chunk = chunks[index];
		if (chunk !== undefined) parts.push(decoder.decode(chunk, { stream: true }));
	}
	parts.push(decoder.decode());

	return parts.join("");
}

compare("stderr tail trim: Array.shift vs head index", {
	variants: [
		{ name: "Array.shift", fn: () => collectStderrTailShift() },
		{ name: "head index", fn: () => collectStderrTailHeadIndex() },
	],
	equal: (a, b) => a === b,
});

const workerPoolRunning = new Map<string, { item: { operationId: string } }>();
for (let index = 0; index < 1000; index++) {
	workerPoolRunning.set(`job-${index}`, { item: { operationId: `op-${index % 50}` } });
}
// Absent from the map: the slot-release flush path, which scans every live execution.
const RELEASE_OPERATION_ID = "op-released";

function workerPoolHasOtherViaSpread(): boolean {
	return [...workerPoolRunning.values()].some((other) => other.item.operationId === RELEASE_OPERATION_ID);
}

function workerPoolHasOtherViaLoop(): boolean {
	for (const other of workerPoolRunning.values()) {
		if (other.item.operationId === RELEASE_OPERATION_ID) return true;
	}

	return false;
}

compare("worker pool release: [...values()].some vs direct iteration", {
	variants: [
		{ name: "[...values()].some", fn: () => workerPoolHasOtherViaSpread() },
		{ name: "direct iteration", fn: () => workerPoolHasOtherViaLoop() },
	],
	batch: 32,
	equal: (a, b) => a === b,
});

const subtitleSniffBytes = new TextEncoder()
	.encode("WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nBenchmark subtitle line\n\n".repeat(10))
	.slice(0, 512);
const sharedSubtitleSniffDecoder = new TextDecoder();

function subtitleSniffNewDecoder(): string {
	return new TextDecoder().decode(subtitleSniffBytes);
}

function subtitleSniffSharedDecoder(): string {
	return sharedSubtitleSniffDecoder.decode(subtitleSniffBytes);
}

compare("subtitle sniff: new TextDecoder per call vs shared decoder", {
	variants: [
		{ name: "new TextDecoder per call", fn: () => subtitleSniffNewDecoder() },
		{ name: "shared decoder", fn: () => subtitleSniffSharedDecoder() },
	],
	batch: 128,
	equal: (a, b) => a === b,
});

// ─── Discover snapshot encode ─────────────────────────────────────────────
// Local copies of the pre-/post-change encode shapes: the old path serialized
// the view for the checksum, again for the envelope body, and again to weigh
// it for the memory cache; the new path serializes once and concatenates the
// envelope fields around that string.
const DISCOVER_SNAPSHOT_DATE_TAG = "__rvDiscoverDate";
const DISCOVER_SNAPSHOT_HEAP_FACTOR = 3;
const DISCOVER_SNAPSHOT_PROFILE_ID = "profile-1";
const DISCOVER_SNAPSHOT_GENERATED_AT = "2026-01-02T03:04:05.000Z";

function discoverSnapshotDateReplacer(this: Record<string, unknown>, key: string, value: unknown): unknown {
	const original = this[key];

	return original instanceof Date ? { [DISCOVER_SNAPSHOT_DATE_TAG]: original.toISOString() } : value;
}

function serializeDiscoverSnapshotView(view: DiscoverResponse): string {
	return JSON.stringify(view, discoverSnapshotDateReplacer);
}

function discoverSnapshotItem(index: number): MetadataWithRelation {
	const createdAt = new Date(Date.UTC(2025, 0, 1) + index * 86_400_000).toISOString();
	const person = (personIndex: number, name: string) => ({
		id: `person-${personIndex}`,
		stableKey: `person-${personIndex}`,
		imageId: null,
		name,
		biography: "Benchmark biography text long enough to resemble a real person record.",
		gender: null,
		birthday: "1990-05-17",
		knownCredits: 24,
		popularity: 31.5,
		createdAt,
		updatedAt: createdAt,
	});

	return {
		id: `meta-${String(index).padStart(6, "0")}`,
		title: `Benchmark Title ${index}`,
		originalTitle: `Benchmark Original Title ${index}`,
		overview: "Benchmark overview text for a realistic Discover card, long enough to resemble a real synopsis.",
		tagline: "A benchmark tagline",
		type: index % 3 === 0 ? "tv_show" : "movie",
		status: "Released",
		contentRating: "PG-13",
		releaseDate: "2024-05-17",
		runtimeSeconds: null,
		originCountry: "US",
		createdAt,
		updatedAt: createdAt,
		collections: [
			{
				id: "collection-benchmark",
				stableKey: "collection-benchmark",
				name: "Benchmark Collection",
				sortMode: "release_date",
				createdAt,
				updatedAt: createdAt,
			},
		],
		companies: [
			{
				id: "company-benchmark",
				stableKey: "company-benchmark",
				imageId: null,
				name: "Benchmark Studios",
				originalName: null,
				createdAt,
				updatedAt: createdAt,
			},
		],
		genres: [
			{ id: "genre-drama", stableKey: "genre-drama", name: "Drama", createdAt, updatedAt: createdAt },
			{ id: "genre-comedy", stableKey: "genre-comedy", name: "Comedy", createdAt, updatedAt: createdAt },
		],
		keywords: [{ id: "keyword-benchmark", stableKey: "keyword-benchmark", name: "benchmark", createdAt, updatedAt: createdAt }],
		cast: [{ role: "lead", character: "Hero", sortOrder: 0, data: person(index * 2, `Lead Actor ${index}`) }],
		crew: [{ job: "Director", department: "Directing", data: person(index * 2 + 1, `Director ${index}`) }],
		images: [
			{
				imageType: "poster",
				data: {
					id: `image-${index}`,
					contentType: "image/jpeg",
					width: 500,
					height: 750,
					fileSize: 48_000,
					createdAt,
					updatedAt: createdAt,
				},
			},
		],
		rating: {
			avgScore: 8.2,
			scores: [
				{
					metadataId: `meta-${index}`,
					source: "tmdb",
					label: "TMDB",
					value: 8.2,
					votes: 1234,
					maxValue: 10,
					url: "https://example.invalid/tmdb",
				},
			],
		},
		providers: [
			{
				id: "provider-tmdb",
				stableKey: "provider-tmdb",
				name: "TMDB",
				entityType: "movie",
				externalId: `tmdb-${index}`,
				createdAt,
				updatedAt: createdAt,
			},
		],
		lockedFields: [],
	};
}

const discoverSnapshotView: DiscoverResponse = {
	recentlyAddedMovies: Array.from({ length: 12 }, (_, index) => discoverSnapshotItem(index)),
	recentlyAddedShows: Array.from({ length: 8 }, (_, index) => discoverSnapshotItem(100 + index)),
	recommendations: Array.from({ length: 12 }, (_, index) => discoverSnapshotItem(200 + index)),
	recommendedMovies: Array.from({ length: 6 }, (_, index) => discoverSnapshotItem(300 + index)),
	recommendedShows: Array.from({ length: 6 }, (_, index) => discoverSnapshotItem(400 + index)),
	recommendationReasons: Array.from({ length: 12 }, (_, index) => ({
		metadataId: `meta-${String(200 + index).padStart(6, "0")}`,
		kind: "genre" as const,
		label: "Drama",
	})),
	trending: Array.from({ length: 10 }, (_, index) => discoverSnapshotItem(500 + index)),
};

interface DiscoverSnapshotEncodeResult {
	checksum: string;
	body: string;
	weight: number;
}

function encodeDiscoverSnapshotDoubleSerialize(view: DiscoverResponse): DiscoverSnapshotEncodeResult {
	const checksum = createHash("sha256").update(serializeDiscoverSnapshotView(view)).digest("hex");
	const envelope = {
		version: DISCOVER_SNAPSHOT_VERSION,
		profileId: DISCOVER_SNAPSHOT_PROFILE_ID,
		generatedAt: DISCOVER_SNAPSHOT_GENERATED_AT,
		checksum,
		dirty: false,
		view,
	};
	const body = JSON.stringify(envelope, discoverSnapshotDateReplacer);
	const weight = Buffer.byteLength(serializeDiscoverSnapshotView(view), "utf8") * DISCOVER_SNAPSHOT_HEAP_FACTOR;

	return { checksum, body, weight };
}

function encodeDiscoverSnapshotSingleSerialize(view: DiscoverResponse): DiscoverSnapshotEncodeResult {
	const viewJson = serializeDiscoverSnapshotView(view);
	const checksum = createHash("sha256").update(viewJson).digest("hex");
	const body =
		`{"version":${JSON.stringify(DISCOVER_SNAPSHOT_VERSION)},` +
		`"profileId":${JSON.stringify(DISCOVER_SNAPSHOT_PROFILE_ID)},` +
		`"generatedAt":${JSON.stringify(DISCOVER_SNAPSHOT_GENERATED_AT)},` +
		`"checksum":${JSON.stringify(checksum)},` +
		`"dirty":${JSON.stringify(false)},` +
		`"view":${viewJson}}`;
	const weight = Buffer.byteLength(viewJson, "utf8") * DISCOVER_SNAPSHOT_HEAP_FACTOR;

	return { checksum, body, weight };
}

compare("discover snapshot encode: double serialize vs single serialize + concat", {
	variants: [
		{ name: "double serialize", fn: () => encodeDiscoverSnapshotDoubleSerialize(discoverSnapshotView) },
		{ name: "single serialize + concat", fn: () => encodeDiscoverSnapshotSingleSerialize(discoverSnapshotView) },
	],
	batch: 4,
	equal: (a, b) => isRecord(a) && isRecord(b) && a.checksum === b.checksum && a.body === b.body && a.weight === b.weight,
});

// ─── Plugin chain clones ────────────────────────────────────────────────────
// Local copies of the old and new plugin.hooks/plugin.operations before-chain
// shapes (sync handlers, no timeout/reliability wrappers): the old chain
// cloned+froze after every handler — even a returned frozen input and even
// after the last handler — and the operation wrappers cloned+froze a second
// time. The new chain reuses a returned frozen input and skips the clone
// after the last handler, and passes the chain's frozen clone straight to
// the handler.
interface PluginChainCandidate {
	title: string;
	year: number;
	identity: { providerId: string; entityType: string; externalId: string };
	genres: string[];
	tags: string[];
	artwork: Array<{ type: string; url: string; width: number }>;
	fields: Record<string, string>;
}

const pluginChainCandidate: PluginChainCandidate = {
	title: "Benchmark Candidate",
	year: 2026,
	identity: { providerId: "tmdb", entityType: "movie", externalId: "123" },
	genres: ["Drama", "Sci-Fi", "Adventure"],
	tags: ["benchmark", "plugin", "chain"],
	artwork: [
		{ type: "poster", url: "https://example.invalid/poster.jpg", width: 500 },
		{ type: "backdrop", url: "https://example.invalid/backdrop.jpg", width: 1920 },
	],
	fields: { source: "bench", locale: "en-US", edition: "director" },
};

type PluginChainHandler = (input: Readonly<PluginChainCandidate>) => PluginChainCandidate;

const pluginChainEcho: PluginChainHandler = (input) => input;
const pluginChainReplacement: PluginChainHandler = (input) => ({
	...input,
	title: `${input.title} (edited)`,
	identity: { ...input.identity },
	genres: [...input.genres],
	tags: [...input.tags],
	artwork: input.artwork.map((artwork) => ({ ...artwork })),
	fields: { ...input.fields },
});

function pluginHookChainClonePerStep(candidate: PluginChainCandidate, handlers: readonly PluginChainHandler[]): PluginChainCandidate {
	let transformed = candidate;
	let frozenInput = deepFreeze(structuredClone(candidate));

	for (const handler of handlers) {
		const result = handler(frozenInput);
		transformed = result;
		frozenInput = deepFreeze(structuredClone(result));
	}

	return transformed;
}

function pluginHookChainReuseFrozen(candidate: PluginChainCandidate, handlers: readonly PluginChainHandler[]): PluginChainCandidate {
	if (handlers.length === 0) return candidate;

	let transformed = candidate;
	let frozenInput = deepFreeze(structuredClone(candidate));

	for (const [index, handler] of handlers.entries()) {
		const result = handler(frozenInput);
		transformed = result;
		if (result !== frozenInput && index < handlers.length - 1) {
			frozenInput = deepFreeze(structuredClone(result));
		}
	}

	return transformed;
}

function pluginOperationBeforeDoubleClone(candidate: PluginChainCandidate, handlers: readonly PluginChainHandler[]): PluginChainCandidate {
	let transformed = candidate;
	let frozen = deepFreeze(structuredClone(candidate));

	for (const handler of handlers) {
		const result = handler(deepFreeze(structuredClone(frozen)));
		transformed = result;
		frozen = deepFreeze(structuredClone(result));
	}

	return transformed;
}

function pluginOperationBeforeSingleFrozen(candidate: PluginChainCandidate, handlers: readonly PluginChainHandler[]): PluginChainCandidate {
	if (handlers.length === 0) return candidate;

	let transformed = candidate;
	let frozen = deepFreeze(structuredClone(candidate));

	for (const [index, handler] of handlers.entries()) {
		const current = frozen;
		const result = handler(current);
		transformed = result;
		if (result !== current && index < handlers.length - 1) {
			frozen = deepFreeze(structuredClone(result));
		}
	}

	return transformed;
}

const pluginChainResultsEqual = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

compare("plugin hook chain: clone per step vs reuse frozen/skip last (1 hook, returns input)", {
	variants: [
		{ name: "clone per step", fn: () => pluginHookChainClonePerStep(pluginChainCandidate, [pluginChainEcho]) },
		{ name: "reuse frozen/skip last", fn: () => pluginHookChainReuseFrozen(pluginChainCandidate, [pluginChainEcho]) },
	],
	batch: 32,
	equal: pluginChainResultsEqual,
});

compare("plugin hook chain: clone per step vs reuse frozen/skip last (3 hooks)", {
	variants: [
		{
			name: "clone per step",
			fn: () => pluginHookChainClonePerStep(pluginChainCandidate, [pluginChainReplacement, pluginChainEcho, pluginChainReplacement]),
		},
		{
			name: "reuse frozen/skip last",
			fn: () => pluginHookChainReuseFrozen(pluginChainCandidate, [pluginChainReplacement, pluginChainEcho, pluginChainReplacement]),
		},
	],
	batch: 32,
	equal: pluginChainResultsEqual,
});

compare("plugin operation before: clone without handlers vs early return (0 handlers)", {
	variants: [
		{ name: "clone without handlers", fn: () => pluginOperationBeforeDoubleClone(pluginChainCandidate, []) },
		{ name: "early return", fn: () => pluginOperationBeforeSingleFrozen(pluginChainCandidate, []) },
	],
	batch: 32,
	equal: pluginChainResultsEqual,
});

compare("plugin operation before: double clone vs single frozen clone (1 handler)", {
	variants: [
		{ name: "double clone", fn: () => pluginOperationBeforeDoubleClone(pluginChainCandidate, [pluginChainReplacement]) },
		{ name: "single frozen clone", fn: () => pluginOperationBeforeSingleFrozen(pluginChainCandidate, [pluginChainReplacement]) },
	],
	batch: 32,
	equal: pluginChainResultsEqual,
});

// ─── History export, response-body weigh, image-variant invalidation ──────
// Parameterized local copies of the old/new shapes: one code path per pair,
// with the batch size / stored-length / index switches as the only variance,
// so the comparison isolates chunking, byte counting and key lookup.
const historyExportBenchRows: HistoryExportRow[] = Array.from({ length: 200 }, (_, index) => {
	const episode = index % 3 === 0;

	return {
		title: episode ? `Benchmark Show ${index}, "Season ${1 + (index % 9)} — Édition"` : `Benchmark Film ${index} — Director's Cut`,
		type: episode ? "tv_show" : "movie",
		year: `${1990 + (index % 35)}`,
		season: episode ? 1 + (index % 9) : null,
		episode: episode ? 1 + (index % 24) : null,
		watchedAt: `2026-${String(1 + (index % 12)).padStart(2, "0")}-15T20:30:00.000Z`,
		position: episode ? (index % 2400) + 120 : (index % 5400) + 300,
		duration: episode ? 2700 : 7200,
		completed: index % 4 !== 0,
		source: index % 5 === 0 ? "event" : "history",
	};
});

const historyExportBenchLine = (row: HistoryExportRow): string =>
	`${toCsvLine([row.title, row.type, row.year, row.season, row.episode, row.watchedAt, row.position, row.duration, row.completed, row.source])}\n`;

function encodeHistoryExportBench(batchRows: number): Uint8Array[] {
	const encoder = new TextEncoder();
	const chunks: Uint8Array[] = [encoder.encode(`${HISTORY_EXPORT_CSV_HEADER}\n`)];

	for (let start = 0; start < historyExportBenchRows.length; start += batchRows) {
		const slice = historyExportBenchRows.slice(start, start + batchRows);
		if (batchRows === 1) {
			for (const row of slice) chunks.push(encoder.encode(historyExportBenchLine(row)));
		} else {
			chunks.push(encoder.encode(slice.map((row) => historyExportBenchLine(row)).join("")));
		}
	}

	return chunks;
}

function historyExportBenchText(value: unknown): string {
	if (!Array.isArray(value)) return "";

	const decoder = new TextDecoder();
	const parts: string[] = [];
	for (const chunk of value) {
		if (chunk instanceof Uint8Array) parts.push(decoder.decode(chunk, { stream: true }));
	}
	parts.push(decoder.decode());

	return parts.join("");
}

compare("history export: chunk per row vs batched rows", {
	variants: [
		{ name: "chunk per row", fn: () => encodeHistoryExportBench(1) },
		{ name: "batched 50 rows", fn: () => encodeHistoryExportBench(50) },
	],
	batch: 8,
	equal: (a, b) => historyExportBenchText(a) === historyExportBenchText(b),
});

interface ResponseBodyWeighBenchEntry {
	body: string;
	bodyByteLength: number;
	encoded: Map<string, Uint8Array<ArrayBuffer>>;
}

const responseBodyWeighBenchEntry: ResponseBodyWeighBenchEntry = (() => {
	const body = buildCatalogPayload(24);

	return {
		body,
		bodyByteLength: Buffer.byteLength(body, "utf8"),
		encoded: new Map([
			["gzip", new Uint8Array(4096)],
			["br", new Uint8Array(3800)],
		]),
	};
})();

function weighResponseBodyBench(entry: ResponseBodyWeighBenchEntry, useStoredLength: boolean): number {
	let encodedBytes = 0;
	for (const variant of entry.encoded.values()) encodedBytes += variant.byteLength;

	const bodyBytes = useStoredLength ? entry.bodyByteLength : Buffer.byteLength(entry.body, "utf8");

	return (bodyBytes + encodedBytes) * 2;
}

compare("response cache weigh: byteLength per insert vs stored length", {
	variants: [
		{ name: "byteLength per weigh", fn: () => weighResponseBodyBench(responseBodyWeighBenchEntry, false) },
		{ name: "stored length", fn: () => weighResponseBodyBench(responseBodyWeighBenchEntry, true) },
	],
	batch: 32,
	equal: (a, b) => a === b,
});

const IMAGE_VARIANT_BENCH_TARGET_ID = "img-target-bench";
const imageVariantBenchKeys: string[] = Array.from({ length: 1020 }, (_, index) => `img-bench-${index}_384_0_60_v${index % 3}.webp`);
imageVariantBenchKeys.push(...[384, 768, 1280, 1920].map((width) => `${IMAGE_VARIANT_BENCH_TARGET_ID}_${width}_0_80_v2.webp`));

function buildImageVariantBenchCache(): Map<string, number> {
	return new Map(imageVariantBenchKeys.map((key) => [key, key.length] as const));
}

function addImageVariantBenchToIndex(index: Map<string, Set<string>>, key: string): void {
	const imageId = key.slice(0, key.indexOf("_"));
	const keys = index.get(imageId);
	if (keys) keys.add(key);
	else index.set(imageId, new Set([key]));
}

const imageVariantBenchScanCache = buildImageVariantBenchCache();
const imageVariantBenchIndexedCache = buildImageVariantBenchCache();
const imageVariantBenchIndex = new Map<string, Set<string>>();
for (const key of imageVariantBenchKeys) addImageVariantBenchToIndex(imageVariantBenchIndex, key);

// Restores the deleted variants before returning, so every timed call deletes
// the same 4 keys from the same 1024-entry cache.
function invalidateImageVariantsBench(indexed: boolean): string {
	const cache = indexed ? imageVariantBenchIndexedCache : imageVariantBenchScanCache;
	const removed: string[] = [];

	if (indexed) {
		const keys = imageVariantBenchIndex.get(IMAGE_VARIANT_BENCH_TARGET_ID) ?? new Set<string>();
		imageVariantBenchIndex.delete(IMAGE_VARIANT_BENCH_TARGET_ID);
		for (const key of keys) {
			cache.delete(key);
			removed.push(key);
		}
	} else {
		// Materialize the key list first, as MemoryCache.keys() does.
		const scannedKeys: string[] = [];
		for (const key of cache.keys()) scannedKeys.push(key);

		for (const key of scannedKeys) {
			if (!key.startsWith(`${IMAGE_VARIANT_BENCH_TARGET_ID}_`)) continue;
			cache.delete(key);
			removed.push(key);
		}
	}

	for (const key of removed) {
		cache.set(key, key.length);
		if (indexed) addImageVariantBenchToIndex(imageVariantBenchIndex, key);
	}

	return removed.toSorted().join("|");
}

compare("image variant cache: keys() scan vs prefix index", {
	variants: [
		{ name: "keys() scan (1024 entries)", fn: () => invalidateImageVariantsBench(false) },
		{ name: "prefix index (1024 entries)", fn: () => invalidateImageVariantsBench(true) },
	],
	batch: 32,
	equal: (a, b) => a === b,
});

// ─── Global title search ranking (metadata-search.reader searchGlobal) ─────
// Local copies: current map→sort→map→slice vs single-pass bounded selection.
// Every variant pays the same titleSearchRelevancePrepared calls — the needle
// is already folded once by prepareSearchNeedle, and normalizeForFuzzy(title)
// is cached — so only the selection structure is measured.
interface SearchRankCandidate {
	id: string;
	title: string;
	type: "movie" | "tv_show";
	originalTitle: string | null;
}

const SEARCH_RANK_LIMIT = 24;
const searchRankNeedle = prepareSearchNeedle("star");
const searchRankTitles = [
	"Star",
	"Star Wars",
	"Star Trek Beyond",
	"Stardust Memories",
	"Starlight Journey",
	"Starship Troopers",
	"A Star Is Born",
	"The Star Chamber",
	"Dark Star Rising",
	"Lone Star State",
	"Superstar Cop",
	"Megastar",
	"Starring Role",
	"Star-Crossed Lovers",
	"Étoile Star",
	"Stärkind",
	"Sister Act",
	"Stellar Voyage",
	"The Dark Knight",
	"Interstellar Travel",
	"Scar Tissue",
	"Stanley Story",
	"Tarsier Tales",
	"Moonlight Sonata",
];

const searchRankCandidates: SearchRankCandidate[] = Array.from({ length: 120 }, (_, index) => {
	const baseTitle = searchRankTitles[index % searchRankTitles.length] ?? "Star";
	const cycle = Math.floor(index / searchRankTitles.length);
	let originalTitle: string | null = `Original Film ${index}`;
	if (index % 4 === 0) originalTitle = null;
	else if (index % 4 === 1) originalTitle = `Star Original ${index}`;

	return {
		id: `rank-${index}`,
		title: cycle === 0 ? baseTitle : `${baseTitle} ${cycle}`,
		type: index % 7 === 0 ? "tv_show" : "movie",
		originalTitle,
	};
});

function searchRankTier(needle: string, row: SearchRankCandidate): number {
	return Math.min(
		titleSearchRelevancePrepared(needle, row.title),
		row.originalTitle ? titleSearchRelevancePrepared(needle, row.originalTitle) : 5,
	);
}

function rankSearchTitlesCurrent(candidates: readonly SearchRankCandidate[], needle: string, limit: number): string {
	return candidates
		.map((row, index) => ({ row, index, tier: searchRankTier(needle, row) }))
		.toSorted((left, right) => left.tier - right.tier || left.index - right.index)
		.map(({ row: { id, title, type } }) => ({ id, title, type }))
		.slice(0, limit)
		.map(({ id }) => id)
		.join(",");
}

function rankSearchTitlesBounded(candidates: readonly SearchRankCandidate[], needle: string, limit: number): string {
	const best: Array<{ row: SearchRankCandidate; tier: number; index: number }> = [];
	for (let index = 0; index < candidates.length; index++) {
		const row = candidates[index];
		if (!row) continue;

		const tier = searchRankTier(needle, row);
		let insertAt = best.length;
		while (insertAt > 0) {
			const previous = best[insertAt - 1];
			if (!previous || previous.tier <= tier) break;

			insertAt--;
		}

		// A full list whose insertion point is the end holds only entries at
		// least as good as this candidate (earlier index wins any tier tie).
		if (best.length >= limit && insertAt === best.length) continue;

		best.splice(insertAt, 0, { row, tier, index });
		if (best.length > limit) best.pop();
	}

	return best
		.map(({ row: { id, title, type } }) => ({ id, title, type }))
		.map(({ id }) => id)
		.join(",");
}

function rankSearchTitlesBucketed(candidates: readonly SearchRankCandidate[], needle: string, limit: number): string {
	// Relevance tiers are exactly 0–5 and later candidates never beat earlier
	// ones within a tier, so keeping the first `limit` rows per tier suffices:
	// concatenating tiers 0–5 and stopping at `limit` is the global order.
	const buckets: SearchRankCandidate[][] = [[], [], [], [], [], []];
	for (const row of candidates) {
		const bucket = buckets[searchRankTier(needle, row)];
		if (bucket && bucket.length < limit) bucket.push(row);
	}

	const ranked: SearchRankCandidate[] = [];
	for (const bucket of buckets) {
		for (const row of bucket) {
			if (ranked.length >= limit) break;

			ranked.push(row);
		}

		if (ranked.length >= limit) break;
	}

	return ranked
		.map(({ id, title, type }) => ({ id, title, type }))
		.map(({ id }) => id)
		.join(",");
}

compare("global title ranking: map+sort+slice vs bounded selection (120 candidates, limit 24)", {
	variants: [
		{
			name: "map + sort + map + slice",
			fn: () => rankSearchTitlesCurrent(searchRankCandidates, searchRankNeedle, SEARCH_RANK_LIMIT),
		},
		{
			name: "bounded insertion (<=limit)",
			fn: () => rankSearchTitlesBounded(searchRankCandidates, searchRankNeedle, SEARCH_RANK_LIMIT),
		},
		{
			name: "tier buckets (0-5)",
			fn: () => rankSearchTitlesBucketed(searchRankCandidates, searchRankNeedle, SEARCH_RANK_LIMIT),
		},
	],
	batch: 16,
	equal: (a, b) => a === b,
});

// ─── Hook identity early return + cached collator ─────────────────────────
// Local copies of the shipped shapes differing only in the line under test:
// assertHookChangesAllowed (plugin.hooks.ts) rebuilding its key set even when
// pluginHookBus.run returned the original reference (no hook ran), and the
// admin filesystem browse sort (filesystem.service.ts) passing an options
// object to localeCompare, which rebuilds a collator per comparison.
function hookChangesAllowedLegacy(original: object, changed: object, mutableFields: readonly string[]): boolean {
	const fields = new Set([...Object.keys(original), ...Object.keys(changed)]);
	for (const field of fields) {
		if (mutableFields.includes(field)) continue;
		if (Bun.deepEquals(Reflect.get(original, field), Reflect.get(changed, field))) continue;

		return false;
	}

	return true;
}

function hookChangesAllowedIdentity(original: object, changed: object, mutableFields: readonly string[]): boolean {
	if (changed === original) return true;

	return hookChangesAllowedLegacy(original, changed, mutableFields);
}

const hookSeekCandidate = { sessionId: "session-123", position: 42 };
const hookSeekClone = { sessionId: "session-123", position: 42 };
const hookBigCandidate = {
	type: "movie",
	identity: { providerId: "tmdb", entityType: "movie", externalId: "123" },
	title: "Original title",
	overview: "Some overview text",
	year: 2026,
	genres: ["Drama", "Sci-Fi"],
	tags: ["a", "b"],
	runtime: 5400,
	artwork: [{ type: "poster", width: 500, height: 750 }],
	lockedFields: ["title"],
	source: "bench",
	locale: "en-US",
};
const hookBigClone = structuredClone(hookBigCandidate);

function hookAllowedCount(
	allowed: (original: object, changed: object, mutableFields: readonly string[]) => boolean,
	original: object,
	changed: object,
	mutableFields: readonly string[],
	calls: number,
): number {
	let count = 0;
	for (let index = 0; index < calls; index++) if (allowed(original, changed, mutableFields)) count++;

	return count;
}

compare("assertHookChangesAllowed: full key-set vs identity early return (seek-shaped, identity)", {
	variants: [
		{
			name: "full key-set (before)",
			fn: () => hookAllowedCount(hookChangesAllowedLegacy, hookSeekCandidate, hookSeekCandidate, ["position"], 512),
		},
		{
			name: "identity early return (after)",
			fn: () => hookAllowedCount(hookChangesAllowedIdentity, hookSeekCandidate, hookSeekCandidate, ["position"], 512),
		},
	],
	iterations: 50,
	batch: 32,
	equal: (a, b) => a === b,
});

compare("assertHookChangesAllowed: full key-set vs identity early return (seek-shaped, deep-equal distinct control)", {
	variants: [
		{
			name: "full key-set (before)",
			fn: () => hookAllowedCount(hookChangesAllowedLegacy, hookSeekCandidate, hookSeekClone, ["position"], 512),
		},
		{
			name: "identity early return, falls through (after)",
			fn: () => hookAllowedCount(hookChangesAllowedIdentity, hookSeekCandidate, hookSeekClone, ["position"], 512),
		},
	],
	iterations: 50,
	batch: 32,
	equal: (a, b) => a === b,
});

compare("assertHookChangesAllowed: full key-set vs identity early return (12-key candidate, identity)", {
	variants: [
		{
			name: "full key-set (before)",
			fn: () => hookAllowedCount(hookChangesAllowedLegacy, hookBigCandidate, hookBigCandidate, ["title"], 512),
		},
		{
			name: "identity early return (after)",
			fn: () => hookAllowedCount(hookChangesAllowedIdentity, hookBigCandidate, hookBigCandidate, ["title"], 512),
		},
	],
	iterations: 50,
	batch: 32,
	equal: (a, b) => a === b,
});

compare("assertHookChangesAllowed: full key-set vs identity early return (12-key candidate, deep-equal distinct control)", {
	variants: [
		{
			name: "full key-set (before)",
			fn: () => hookAllowedCount(hookChangesAllowedLegacy, hookBigCandidate, hookBigClone, ["title"], 512),
		},
		{
			name: "identity early return, falls through (after)",
			fn: () => hookAllowedCount(hookChangesAllowedIdentity, hookBigCandidate, hookBigClone, ["title"], 512),
		},
	],
	iterations: 50,
	batch: 32,
	equal: (a, b) => a === b,
});

const FILESYSTEM_BROWSE_SPECIALS = [
	"Äpfel",
	"äpfel",
	"APPLE",
	"Apple",
	"apple",
	"Ápple",
	"Éclair",
	"eclair",
	"Zebra",
	"zebra",
	"Öl",
	"Übung",
	"ßeta",
	"Ångström",
	"Angstrom",
	"Movies",
	"movies",
	"2024 Films",
	"a",
	"A",
	"ä",
	"Ä",
];

function filesystemBrowseNames(count: number): string[] {
	const names = [...FILESYSTEM_BROWSE_SPECIALS];
	const prefixes = ["Film", "movie", "MOVIE", "Ära", "era", "Été", "ete", "Zoo", "zoo", "År", "ar", "Öl"];
	let seed = 123456789;
	const rand = () => {
		seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;

		return seed / 0x7fffffff;
	};
	while (names.length < count) {
		const prefix = prefixes[Math.floor(rand() * prefixes.length)] ?? "Film";
		names.push(`${prefix} ${Math.floor(rand() * count * 3)}`);
	}

	return names;
}

const BASE_COLLATOR_BENCH = new Intl.Collator(undefined, { sensitivity: "base" });
const filesystemBrowse120 = filesystemBrowseNames(120);
const filesystemBrowse2000 = filesystemBrowseNames(2000);

function sortFilesystemBrowse(names: readonly string[], sorts: number, cached: boolean): string {
	let sorted: string[] = [];
	for (let index = 0; index < sorts; index++) {
		sorted = cached
			? names.toSorted((a, b) => BASE_COLLATOR_BENCH.compare(a, b))
			: names.toSorted((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
	}

	return sorted.join("|");
}

compare("filesystem browse sort: localeCompare with options vs cached Intl.Collator (120 names, 200 sorts)", {
	variants: [
		{ name: "localeCompare options (before)", fn: () => sortFilesystemBrowse(filesystemBrowse120, 200, false) },
		{ name: "cached Intl.Collator (after)", fn: () => sortFilesystemBrowse(filesystemBrowse120, 200, true) },
	],
	iterations: 15,
	batch: 1,
	equal: (a, b) => a === b,
});

compare("filesystem browse sort: localeCompare with options vs cached Intl.Collator (2000 names, 5 sorts)", {
	variants: [
		{ name: "localeCompare options (before)", fn: () => sortFilesystemBrowse(filesystemBrowse2000, 5, false) },
		{ name: "cached Intl.Collator (after)", fn: () => sortFilesystemBrowse(filesystemBrowse2000, 5, true) },
	],
	iterations: 15,
	batch: 1,
	equal: (a, b) => a === b,
});

// ─── Yield primitives vs loopback HTTP ────────────────────────────────────
// Background slices (scanner, census, discover scoring) hand the loop back with
// different primitives: Bun.sleep(0), Bun.sleep(1) / setTimeout(0) (~1 ms), or
// setImmediate. A 1 ms timer probe cannot see socket-poll starvation, so this
// task also fetches from a loopback server while fixed synchronous work runs:
// per-chunk yields (count-based, ~10 ms chunk) vs a 2 ms time slice (clock
// checked every ~0.25 ms of work). The work-only phase (no fetch loop) gives
// the yield overhead without client competition on the same loop.
const yieldProbeKeys = Array.from({ length: 4096 }, (_, index) => `feature\u0000key-${index}`);
const yieldProbeScratch = new Map<string, number>();

function yieldProbeStep(index: number): number {
	// Sixteen map operations per unit: heavy enough that loop-shape overhead
	// does not dominate the yield cost being measured.
	let sink = 0;
	for (let part = 0; part < 16; part++) {
		const key = yieldProbeKeys[(index * 16 + part) & 4095] ?? "";
		const value = (yieldProbeScratch.get(key) ?? 0) + ((index + part) % 13);
		yieldProbeScratch.set(key, value);
		sink += value % 7;
	}

	return sink;
}

/** Probe units per millisecond on this host, measured over one timed batch after a warm-up batch. */
function calibrateYieldUnitsPerMs(): number {
	let sink = 0;
	for (let index = 0; index < 50_000; index++) sink += yieldProbeStep(index);
	const units = 200_000;
	const startedAt = performance.now();
	for (let index = 0; index < units; index++) sink += yieldProbeStep(index);
	const elapsedMs = performance.now() - startedAt;
	if (sink === -1) throw new Error("yield probe calibration produced no work");

	return units / elapsedMs;
}

interface YieldWorkOptions {
	totalUnits: number;
	/** Yield after this many units (count-based chunk); 0 disables. */
	chunkUnits: number;
	/** Time-sliced mode: check the clock every this many units and yield past `sliceMs`. */
	checkEveryUnits: number;
	sliceMs: number;
	yieldFn: () => Promise<void>;
}

async function runYieldWork({
	totalUnits,
	chunkUnits,
	checkEveryUnits,
	sliceMs,
	yieldFn,
}: YieldWorkOptions): Promise<{ wallMs: number; yields: number }> {
	const startedAt = performance.now();
	let sliceStartedAt = startedAt;
	let yields = 0;
	let sink = 0;
	for (let index = 0; index < totalUnits; index++) {
		sink += yieldProbeStep(index);
		if (chunkUnits > 0) {
			if ((index + 1) % chunkUnits === 0 && index + 1 < totalUnits) {
				await yieldFn();
				yields++;
			}
		} else if (sliceMs > 0 && (index + 1) % checkEveryUnits === 0 && performance.now() - sliceStartedAt >= sliceMs) {
			await yieldFn();
			yields++;
			sliceStartedAt = performance.now();
		}
	}
	if (sink === -1) throw new Error("yield probe work produced no sink");

	return { wallMs: performance.now() - startedAt, yields };
}

const bunSetImmediate = (globalThis as { setImmediate?: (callback: () => void) => unknown }).setImmediate;

interface YieldVariant {
	label: string;
	chunkUnits: number;
	sliceMs: number;
	yieldFn: () => Promise<void>;
}

interface YieldSample {
	workOnlyMs: number;
	withFetchMs: number;
	yields: number;
	fetches: number;
	p50Ms: number;
	p99Ms: number;
	maxMs: number;
	stallMs: number;
}

/** One probe round for a variant: work-only wall, then the same work under loopback fetch + timer probe. */
async function measureYieldVariant(options: YieldWorkOptions, url: string): Promise<YieldSample> {
	const workOnly = await runYieldWork(options);

	let probedAt = performance.now();
	let stallMs = 0;
	const probe = setInterval(() => {
		const now = performance.now();
		stallMs = Math.max(stallMs, now - probedAt - 1);
		probedAt = now;
	}, 1);
	const latencies: number[] = [];
	const fetchState = { stop: false };
	const fetchLoop = (async () => {
		while (!fetchState.stop) {
			const fetchStartedAt = performance.now();
			try {
				const response = await fetch(url);
				await response.text();
			} catch {
				// The server stops after the run; a failed fetch still records its latency.
			}
			latencies.push(performance.now() - fetchStartedAt);
		}
	})();
	const withFetch = await runYieldWork(options);
	fetchState.stop = true;
	await fetchLoop;
	clearInterval(probe);
	await Bun.sleep(5);
	const summary = summarizeLatencies(latencies);

	return {
		workOnlyMs: workOnly.wallMs,
		withFetchMs: withFetch.wallMs,
		yields: withFetch.yields,
		fetches: summary.count,
		p50Ms: summary.p50Ms,
		p99Ms: summary.p99Ms,
		maxMs: summary.maxMs,
		stallMs,
	};
}

task("micro: event-loop yield primitives (loopback HTTP)", async () => {
	const unitsPerMs = calibrateYieldUnitsPerMs();
	const totalUnits = Math.round(unitsPerMs * 150);
	const chunkUnits = Math.round(unitsPerMs * 10);
	const checkEveryUnits = Math.max(1, Math.round(unitsPerMs * 0.25));
	const viaSetImmediate = (): Promise<void> =>
		new Promise<void>((resolve) => {
			bunSetImmediate?.(resolve);
		});
	const variants: YieldVariant[] = [
		{ label: "none (sync)", chunkUnits: 0, sliceMs: 0, yieldFn: () => Promise.resolve() },
		{ label: "chunk ~10ms Bun.sleep(0)", chunkUnits, sliceMs: 0, yieldFn: () => Bun.sleep(0) },
		{ label: "chunk ~10ms Bun.sleep(1)", chunkUnits, sliceMs: 0, yieldFn: () => Bun.sleep(1) },
		{ label: "slice 2ms Bun.sleep(0)", chunkUnits: 0, sliceMs: 2, yieldFn: () => Bun.sleep(0) },
		{ label: "slice 2ms Bun.sleep(1)", chunkUnits: 0, sliceMs: 2, yieldFn: () => Bun.sleep(1) },
	];
	if (bunSetImmediate) {
		variants.push(
			{ label: "chunk ~10ms setImmediate", chunkUnits, sliceMs: 0, yieldFn: viaSetImmediate },
			{ label: "slice 2ms setImmediate", chunkUnits: 0, sliceMs: 2, yieldFn: viaSetImmediate },
		);
	}

	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
	const url = `http://127.0.0.1:${String(server.port)}/`;
	const rows: string[][] = [];
	const metrics: Record<string, ReturnType<typeof metric>> = {};
	const samplesByLabel = new Map<string, YieldSample[]>();
	try {
		// Interleaved rounds: a shared machine drifts, so every variant is
		// measured once per round and reported as the median across rounds.
		for (let round = 0; round < 3; round++) {
			for (const variant of variants) {
				const options = { totalUnits, chunkUnits: variant.chunkUnits, checkEveryUnits, sliceMs: variant.sliceMs, yieldFn: variant.yieldFn };
				const sample = await measureYieldVariant(options, url);
				const samples = samplesByLabel.get(variant.label) ?? [];
				samples.push(sample);
				samplesByLabel.set(variant.label, samples);
			}
		}
	} finally {
		await server.stop(true);
	}
	for (const variant of variants) {
		const samples = samplesByLabel.get(variant.label) ?? [];
		const workOnlyMs = medianOf(samples.map((sample) => sample.workOnlyMs));
		const p99Ms = medianOf(samples.map((sample) => sample.p99Ms));
		const stallMs = medianOf(samples.map((sample) => sample.stallMs));
		rows.push([
			variant.label,
			fmtMs(workOnlyMs),
			fmtMs(medianOf(samples.map((sample) => sample.withFetchMs))),
			String(Math.round(medianOf(samples.map((sample) => sample.yields)))),
			String(Math.round(medianOf(samples.map((sample) => sample.fetches)))),
			fmtMs(medianOf(samples.map((sample) => sample.p50Ms))),
			fmtMs(p99Ms),
			fmtMs(medianOf(samples.map((sample) => sample.maxMs))),
			fmtMs(stallMs),
		]);
		metrics[`${variant.label} work-only wall ms`] = metric(workOnlyMs, false);
		metrics[`${variant.label} fetch p99 ms`] = metric(p99Ms, false);
		metrics[`${variant.label} timer stall ms`] = metric(stallMs, false);
	}

	console.log(
		`[micro] yield probe: ${totalUnits} units/variant (~150ms of work), chunk ${chunkUnits} units, clock check every ${checkEveryUnits} units, median of 3 interleaved rounds`,
	);
	printTable(
		"Yield primitives under fixed work (loopback fetch + 1ms timer probe, median of 3)",
		["variant", "work-only wall", "wall w/fetch", "yields", "fetches", "fetch p50", "fetch p99", "fetch max", "timer stall"],
		rows,
	);

	return { ok: true, data: { metrics } };
});

// ─── Permission derivation and navigation (auth request path) ───────────────
// getProfilePermissions/getNavigation answer every /me/permissions and
// /me/navigation request. The baselines are the pre-optimization code kept
// verbatim, frozen constants included, so the copy cost is the real one.

const BENCH_ADMIN = { role: "admin" } as const;
const BENCH_LOCKED_PROFILE_POLICY = Object.freeze({ lockSwitching: true });
const BENCH_NAVIGATION_POLICY = Object.freeze({ blockPlayback: true, blockDownloads: true, blockProfileCreation: true });
const BENCH_ADMIN_PERMISSIONS = getPermissions(BENCH_ADMIN);
const LEGACY_USER_PERMISSIONS: readonly Permission[] = Object.freeze(["playback.play", "playlists.manage.own"]);
const LEGACY_PLAYBACK_ROUTE_IDS: readonly string[] = Object.freeze([
	"home",
	"library",
	"search",
	"history",
	"collections",
	"playlists",
	"player",
	"settings",
	"my",
	"downloads",
	"remote",
]);
const LEGACY_ADMIN_ROUTE_IDS: readonly string[] = Object.freeze([
	"admin.dashboard",
	"admin.libraries",
	"admin.metadata",
	"admin.media",
	"admin.users",
	"admin.plugins",
	"admin.settings",
	"admin.audit",
	"admin.jobs",
	"admin.updates",
	"admin.backups",
]);

type BenchPrincipal = Parameters<typeof getPermissions>[0];
type BenchNavigationPolicy = Parameters<typeof getNavigation>[1];

function getProfilePermissionsLegacy(user: BenchPrincipal, policy: { lockSwitching: boolean } | undefined): Permission[] {
	const permissions = getPermissions(user);
	if (!policy?.lockSwitching) return permissions;

	return permissions.filter((permission) => LEGACY_USER_PERMISSIONS.includes(permission));
}

function getNavigationLegacy(permissions: readonly Permission[], policy?: BenchNavigationPolicy): ReturnType<typeof getNavigation> {
	const isAdmin = permissions.includes("admin.access");
	const canPlay = permissions.includes("playback.play");
	const hidden = [...(isAdmin ? [] : LEGACY_ADMIN_ROUTE_IDS), ...(canPlay ? [] : LEGACY_PLAYBACK_ROUTE_IDS)];
	const policyHidden: string[] = [];
	if (policy?.blockProfileCreation === true) policyHidden.push("my");
	if (policy?.blockPlayback === true) policyHidden.push("player", "remote");
	if (policy?.blockDownloads === true) policyHidden.push("downloads");
	for (const pageId of policyHidden) {
		if (!hidden.includes(pageId)) hidden.push(pageId);
	}

	return {
		admin: isAdmin ? [...LEGACY_ADMIN_ROUTE_IDS] : [],
		user: canPlay ? LEGACY_PLAYBACK_ROUTE_IDS.filter((pageId) => !policyHidden.includes(pageId)) : [],
		hidden,
		pluginPages: [],
	};
}

compare("permissions: locked-profile includes-filter vs direct copy (admin)", {
	variants: [
		{ name: "filter includes (before)", fn: () => getProfilePermissionsLegacy(BENCH_ADMIN, BENCH_LOCKED_PROFILE_POLICY) },
		{ name: "direct copy (shipped)", fn: () => getProfilePermissions(BENCH_ADMIN, BENCH_LOCKED_PROFILE_POLICY) },
	],
	batch: 16,
	equal: (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => value === b[index]),
});

const NAVIGATION_CASES: Array<[string, BenchNavigationPolicy]> = [
	["admin, no policy", undefined],
	["admin, every policy block", BENCH_NAVIGATION_POLICY],
];
for (const [label, policy] of NAVIGATION_CASES) {
	compare(`navigation: includes-filter vs in-place removal (${label})`, {
		variants: [
			{ name: "filter includes (before)", fn: () => getNavigationLegacy(BENCH_ADMIN_PERMISSIONS, policy) },
			{ name: "in-place removal (shipped)", fn: () => getNavigation(BENCH_ADMIN_PERMISSIONS, policy) },
		],
		batch: 8,
		equal: (a, b) => JSON.stringify(a) === JSON.stringify(b),
	});
}
