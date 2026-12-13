// blocks: ok-file — the snapshot is capped by MAX_SNAPSHOT_BYTES before it is read, and the dirty marker is an empty file
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { HOUR } from "@/config/server/server.constants";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { writeFileAtomic } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import {
	type RecommendationDocumentFrequency,
	RecommendationDocumentFrequencyBuilder,
} from "@/utils/recommendation/recommendation-document-frequency.utils";
import type { RecommendationFeatureStats } from "@/utils/recommendation/recommendation-feature.utils";
import {
	type RecommendationKeywordConcentration,
	RecommendationKeywordConcentrationBuilder,
} from "@/utils/recommendation/recommendation-keyword-concentration.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isRecord } from "@/utils/types/type.utils";

const FILE_NAME = "recommendation-census.v1.json";
const DIRTY_FILE_NAME = `${FILE_NAME}.dirty`;
const STORE_VERSION = 1;
/** Well above any plausible feature census, but small enough to bound a hostile or torn file. */
const MAX_SNAPSHOT_BYTES = 32 * MIB;
/** Entries per stringify chunk when encoding a snapshot section: bounds one synchronous stringify segment. */
const ENCODE_CHUNK_ENTRIES = 1024;
/** Work between event-loop hand-backs while encoding, so a large census cannot hold the loop (the census readers' slice). */
const SNAPSHOT_ENCODE_SLICE_MS = 2;

export interface PersistedRecommendationCensus {
	stats: RecommendationFeatureStats;
	generatedAt: number;
	/** Older than the census TTL: serve it now, refresh it in the background. */
	stale: boolean;
}

export interface RecommendationCensusStoreDependencies {
	/** Directory provider, so tests can point the singleton at an isolated folder. */
	directory?: (() => string) | undefined;
	/** Clock used to decide staleness. */
	clock?: (() => number) | undefined;
}

interface PendingSave {
	stats: RecommendationFeatureStats;
	generatedAt: number;
}

/** The parsed snapshot for one exact file state; staleness is recomputed per load, so only the parse is memoized. */
interface MemoizedSnapshot {
	path: string;
	mtimeMs: number;
	size: number;
	snapshot: PersistedRecommendationCensus;
}

function isNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function parsePairs(value: unknown): Map<string, number> | null {
	if (!Array.isArray(value)) return null;

	const pairs = new Map<string, number>();
	for (const entry of value) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !isNumber(entry[1])) return null;

		pairs.set(entry[0], entry[1]);
	}

	return pairs;
}

/**
 * Parses the persisted document frequencies into the interned arrays the
 * census keeps in memory. Pairs arrive in the order they were written (the
 * builder sorts when they do not), and a key without a known feature kind
 * makes the whole snapshot a miss, exactly like a malformed pair.
 */
function parseDocumentFrequency(value: unknown): RecommendationDocumentFrequency | null {
	if (!Array.isArray(value)) return null;

	const builder = new RecommendationDocumentFrequencyBuilder();
	for (const entry of value) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !isNumber(entry[1])) return null;
		if (!builder.addKeyed(entry[0], entry[1])) return null;
	}

	return builder.build();
}

/**
 * Parses the persisted keyword concentrations into the interned arrays the
 * census keeps in memory. Pairs arrive in the order they were written, and a
 * key that is not a keyword key makes the whole snapshot a miss, exactly like
 * a malformed pair.
 */
function parseKeywordConcentration(value: unknown): RecommendationKeywordConcentration | null {
	if (!Array.isArray(value)) return null;

	const builder = new RecommendationKeywordConcentrationBuilder();
	for (const entry of value) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !isNumber(entry[1])) return null;
		if (!builder.addKeyed(entry[0], entry[1])) return null;
	}

	return builder.build();
}

function isSnapshotStale(generatedAt: number, now: number, dirty: boolean): boolean {
	return now - generatedAt >= HOUR || dirty;
}

function parseSnapshot(raw: string, now: number, dirty: boolean): PersistedRecommendationCensus | null {
	const parsed = safeParseJson(raw);
	if (!isRecord(parsed) || parsed.version !== STORE_VERSION) return null;
	if (!(isNumber(parsed.generatedAt) && isNumber(parsed.totalTitles) && isNumber(parsed.globalMeanRating))) return null;

	const documentFrequency = parseDocumentFrequency(parsed.documentFrequency);
	const keywordConcentration = parseKeywordConcentration(parsed.keywordConcentration);
	const roleWeights = parsePairs(parsed.roleWeights);
	if (!(documentFrequency && keywordConcentration && roleWeights)) return null;

	return {
		stats: {
			totalTitles: parsed.totalTitles,
			documentFrequency,
			globalMeanRating: parsed.globalMeanRating,
			keywordConcentration,
			roleWeights,
		},
		generatedAt: parsed.generatedAt,
		stale: isSnapshotStale(parsed.generatedAt, now, dirty),
	};
}

/**
 * Appends one `[key, value]` section to the snapshot text being built. Pairs
 * are stringified natively in bounded chunks (outer brackets stripped) and
 * the loop hands the event loop back every slice, so the bytes are identical
 * to stringifying the whole section at once without one long sync span.
 */
async function appendEncodedPairs(
	parts: string[],
	entries: Iterable<[string, number]>,
	yieldLoop: () => Promise<void> | undefined,
): Promise<void> {
	parts.push("[");
	let chunk: Array<[string, number]> = [];
	let firstChunk = true;
	const flushChunk = () => {
		if (chunk.length === 0) return;
		if (!firstChunk) parts.push(",");
		firstChunk = false;
		parts.push(JSON.stringify(chunk).slice(1, -1));
		chunk = [];
	};

	for (const [key, value] of entries) {
		chunk.push([key, value]);
		if (chunk.length >= ENCODE_CHUNK_ENTRIES) flushChunk();
		const handedBack = yieldLoop();
		if (handedBack) await handedBack;
	}
	flushChunk();
	parts.push("]");
}

/**
 * Bounded disk cache of the feature census. A restart reads the last good snapshot
 * synchronously instead of paying for the full catalog census on the first Discover
 * build. Writes are atomic and single-flight; any read failure is a miss.
 */
export class RecommendationCensusStore {
	private readonly logger = createLogger("RecommendationCensusStore");
	private directoryProvider: () => string;
	private clock: () => number;
	private saving: Promise<void> | null = null;
	private pending: PendingSave | null = null;
	private memoized: MemoizedSnapshot | null = null;
	private dirtyRevision = 0;
	/** One marker write per dirty cycle: a scan calls markDirty() for every file. */
	private dirtyMarkerPresent = false;

	constructor({ directory, clock }: RecommendationCensusStoreDependencies = {}) {
		this.directoryProvider = directory ?? (() => serverConfig.paths.cache);
		this.clock = clock ?? Date.now;
	}

	/** Test seam: point the singleton at an isolated directory without touching global settings. */
	setDirectory(directoryProvider: () => string): void {
		this.directoryProvider = directoryProvider;
	}

	/** Test seam: pin the clock used for the TTL check. */
	setClock(clock: () => number): void {
		this.clock = clock;
	}

	/** Cheap invalidation marker: a write never rewrites the multi-megabyte snapshot. */
	markDirty(): void {
		this.dirtyRevision += 1;
		if (this.dirtyMarkerPresent) return;

		try {
			writeFileSync(this.dirtyPath(), "");
			this.dirtyMarkerPresent = true;
		} catch {
			// A failed marker write is harmless: the snapshot may still be TTL-stale.
		}
	}

	/**
	 * Parses the persisted snapshot once, at boot, so the first request-path
	 * load hits the memo instead of paying the cold parse. A miss stays a
	 * miss: `load` already turns every read failure into one.
	 */
	warm(): PersistedRecommendationCensus | null {
		return this.load();
	}

	/** Synchronous read so `findRecommendationCensus` can stay synchronous on the request path. */
	load(): PersistedRecommendationCensus | null {
		try {
			const path = this.path();
			const stat = statSync(path);
			// Cap the file before parsing it: a truncated or hostile file must not
			// turn a cache read into a large allocation.
			if (stat.size > MAX_SNAPSHOT_BYTES) return null;

			const dirty = existsSync(this.dirtyPath());
			if (dirty) this.dirtyMarkerPresent = true;

			const memoized = this.memoized;
			if (memoized?.path === path && memoized.mtimeMs === stat.mtimeMs && memoized.size === stat.size) {
				return {
					stats: memoized.snapshot.stats,
					generatedAt: memoized.snapshot.generatedAt,
					stale: isSnapshotStale(memoized.snapshot.generatedAt, this.clock(), dirty),
				};
			}

			const parsed = parseSnapshot(readFileSync(path, "utf8"), this.clock(), dirty);
			this.memoized = null;
			if (parsed) {
				this.memoized = { path, mtimeMs: stat.mtimeMs, size: stat.size, snapshot: parsed };
			}

			return parsed;
		} catch {
			this.memoized = null;

			return null;
		}
	}

	/**
	 * Single-flight write: a refresh landing during an in-flight write replaces
	 * its payload for the next write instead of racing two renames. Errors are
	 * swallowed so callers can detach the promise safely.
	 */
	save(stats: RecommendationFeatureStats, generatedAt: number): Promise<void> {
		this.pending = { stats, generatedAt };
		if (this.saving) return this.saving;

		const run = async () => {
			try {
				while (this.pending) {
					const next = this.pending;
					this.pending = null;
					const revisionAtWrite = this.dirtyRevision;
					// awaits: sequential — the directory must exist before the atomic rename into it
					await createDirectory(this.directoryProvider());
					const content = await this.encode(next);
					await writeFileAtomic(this.path(), content, { chmod: 0o600 });
					// The memo keyed the old file state; drop it only once the new snapshot is in place.
					this.memoized = null;
					// A write landing during the rename keeps its marker for the next refresh.
					if (this.dirtyRevision === revisionAtWrite) this.removeDirtyMarker();
				}
			} catch (error) {
				this.logger.warn("Recommendation census snapshot write failed", { err: error });
			} finally {
				this.saving = null;
			}
		};
		this.saving = run();

		return this.saving;
	}

	/** Drops the snapshot and its marker. */
	clear(): void {
		this.memoized = null;
		this.pending = null;
		this.dirtyRevision += 1;
		this.dirtyMarkerPresent = false;
		for (const path of [this.path(), this.dirtyPath()]) {
			try {
				rmSync(path, { force: true });
			} catch {
				// A missing or unwritable file is already a miss.
			}
		}
	}

	private removeDirtyMarker(): void {
		this.dirtyMarkerPresent = false;
		try {
			rmSync(this.dirtyPath(), { force: true });
		} catch {
			// The marker will be retried by the next successful save.
		}
	}

	/**
	 * Serializes the census in sections, yielding between slices of work. The
	 * header goes through `JSON.stringify` like the whole document did, so
	 * number formatting and field omission match byte for byte.
	 */
	private async encode(entry: PendingSave): Promise<string> {
		const yieldLoop = createLoopYielder(SNAPSHOT_ENCODE_SLICE_MS, { checkEvery: 100, primitive: "turn" });
		const parts = [
			JSON.stringify({
				version: STORE_VERSION,
				generatedAt: entry.generatedAt,
				totalTitles: entry.stats.totalTitles,
				globalMeanRating: entry.stats.globalMeanRating,
			}).slice(0, -1),
			`,"documentFrequency":`,
		];

		await appendEncodedPairs(parts, entry.stats.documentFrequency, yieldLoop);
		parts.push(`,"keywordConcentration":`);
		await appendEncodedPairs(parts, entry.stats.keywordConcentration ?? [], yieldLoop);
		parts.push(`,"roleWeights":`);
		await appendEncodedPairs(parts, entry.stats.roleWeights ?? [], yieldLoop);
		parts.push("}");

		return parts.join("");
	}

	private path(): string {
		return join(this.directoryProvider(), FILE_NAME);
	}

	private dirtyPath(): string {
		return join(this.directoryProvider(), DIRTY_FILE_NAME);
	}
}

export const recommendationCensusStore = new RecommendationCensusStore();
