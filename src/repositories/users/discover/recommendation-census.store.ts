// blocks: ok-file — the snapshot is capped by MAX_CENSUS_SNAPSHOT_BYTES before it is read, and the dirty marker is an empty file
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { HOUR } from "@/config/server/server.constants";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { writeFileAtomic } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { RecommendationDocumentFrequency } from "@/utils/recommendation/recommendation-document-frequency.utils";
import type { RecommendationFeatureStats } from "@/utils/recommendation/recommendation-feature.utils";
import { RecommendationKeywordConcentration } from "@/utils/recommendation/recommendation-keyword-concentration.utils";

import {
	CENSUS_SNAPSHOT_VERSION,
	type CensusSnapshotPayload,
	type CensusSnapshotRequest,
	type CensusSnapshotResponse,
	readCensusSnapshot,
} from "./recommendation-census.snapshot.utils";

const FILE_NAME = "recommendation-census.v1.json";
const DIRTY_FILE_NAME = `${FILE_NAME}.dirty`;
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

/** The slice of `Worker` the warm drives, so a test can drive the reply and failure paths. */
export interface CensusWarmWorker {
	postMessage(message: CensusSnapshotRequest): void;
	terminate(): void;
	unref?(): void;
	addEventListener(type: "message", listener: (event: MessageEvent<CensusSnapshotResponse>) => void): void;
	addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
}

export interface RecommendationCensusStoreDependencies {
	/** Directory provider, so tests can point the singleton at an isolated folder. */
	directory?: (() => string) | undefined;
	/** Clock used to decide staleness. */
	clock?: (() => number) | undefined;
	/** Worker factory, so tests can drive the warm reply and its failure path; the default spawns the real warm worker. */
	createWorker?: (() => CensusWarmWorker) | undefined;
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

function isSnapshotStale(generatedAt: number, now: number, dirty: boolean): boolean {
	return now - generatedAt >= HOUR || dirty;
}

function createCensusWarmWorker(): CensusWarmWorker {
	return new Worker(new URL("./recommendation-census.worker.ts", import.meta.url).href, { name: "recommendation-census-warm" });
}

/** Posts one snapshot read to a fresh worker and settles with its reply; rejects when the worker itself fails. */
function readSnapshotInWorker(path: string, createWorker: () => CensusWarmWorker): Promise<CensusSnapshotResponse> {
	const worker = createWorker();
	// A best-effort warm must never hold the process open while it runs.
	worker.unref?.();

	return new Promise<CensusSnapshotResponse>((resolve, reject) => {
		let settled = false;
		const settle = (complete: () => void): void => {
			if (settled) return;

			settled = true;
			worker.terminate();
			complete();
		};
		worker.addEventListener("message", (event) => settle(() => resolve(event.data)));
		worker.addEventListener("error", (event) =>
			settle(() => reject(new Error(event.message || "Recommendation census warm worker failed"))),
		);
		try {
			const post = worker.postMessage.bind(worker);
			post({ path });
		} catch (error) {
			settle(() => reject(error instanceof Error ? error : new Error(String(error))));
		}
	});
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

/** Rebuilds the memoized value from a worker payload; the view classes wrap the transferred arrays as-is. */
function snapshotFromPayload(payload: CensusSnapshotPayload, now: number, dirty: boolean): PersistedRecommendationCensus {
	const { documentFrequency, keywordConcentration } = payload;

	return {
		stats: {
			totalTitles: payload.totalTitles,
			documentFrequency: new RecommendationDocumentFrequency(documentFrequency.ids, documentFrequency.kindCodes, documentFrequency.counts),
			globalMeanRating: payload.globalMeanRating,
			keywordConcentration: new RecommendationKeywordConcentration(
				keywordConcentration.ids,
				keywordConcentration.concentrations,
				keywordConcentration.sortedIndex,
			),
			roleWeights: new Map(payload.roleWeights),
		},
		generatedAt: payload.generatedAt,
		stale: isSnapshotStale(payload.generatedAt, now, dirty),
	};
}

/**
 * Bounded disk cache of the feature census. A restart reads the last good snapshot
 * instead of paying for the full catalog census on the first Discover build. Writes
 * are atomic and single-flight; any read failure is a miss.
 */
export class RecommendationCensusStore {
	private readonly logger = createLogger("RecommendationCensusStore");
	private directoryProvider: () => string;
	private clock: () => number;
	private readonly createWorker: () => CensusWarmWorker;
	private saving: Promise<void> | null = null;
	private pending: PendingSave | null = null;
	private memoized: MemoizedSnapshot | null = null;
	private warming: Promise<PersistedRecommendationCensus | null> | null = null;
	private dirtyRevision = 0;
	/** One marker write per dirty cycle: a scan calls markDirty() for every file. */
	private dirtyMarkerPresent = false;

	constructor({ directory, clock, createWorker }: RecommendationCensusStoreDependencies = {}) {
		this.directoryProvider = directory ?? (() => serverConfig.paths.cache);
		this.clock = clock ?? Date.now;
		this.createWorker = createWorker ?? createCensusWarmWorker;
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
	 * Parses the persisted snapshot in a worker so boot pays nothing for it on
	 * the main thread, and installs the result into the memo. A worker that
	 * cannot start or fails falls back to the synchronous read, which is exactly
	 * `load()`. Single-flight: a second call joins the running warm instead of
	 * spawning another worker.
	 */
	async warm(): Promise<PersistedRecommendationCensus | null> {
		this.warming ??= this.warmInWorker();
		const running = this.warming;
		try {
			return await running;
		} finally {
			// A joined caller must not clear a newer warm it did not start.
			if (this.warming === running) this.warming = null;
		}
	}

	/** Synchronous read so `findRecommendationCensus` can stay synchronous on the request path. */
	load(): PersistedRecommendationCensus | null {
		try {
			const path = this.path();
			const stat = statSync(path);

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

			const payload = readCensusSnapshot(path);
			this.memoized = null;
			if (!payload) return null;

			const snapshot = snapshotFromPayload(payload, this.clock(), dirty);
			this.memoized = { path, mtimeMs: payload.mtimeMs, size: payload.size, snapshot };

			return snapshot;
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

	private async warmInWorker(): Promise<PersistedRecommendationCensus | null> {
		try {
			const path = this.path();
			const payload = await readSnapshotInWorker(path, this.createWorker);
			if (!payload) return null;

			const dirty = existsSync(this.dirtyPath());
			if (dirty) this.dirtyMarkerPresent = true;
			const snapshot = snapshotFromPayload(payload, this.clock(), dirty);
			this.installWarmSnapshot(path, payload, snapshot);

			return snapshot;
		} catch (error) {
			// A worker that cannot start (unsupported runtime, spawn failure) must
			// not cost the warm: the synchronous read is the exact fallback.
			this.logger.warn("Recommendation census warm worker failed; falling back to the synchronous read", { err: error });

			return this.load();
		}
	}

	/** Installs the worker result only while the file still is the state the worker read; a save or clear since then owns the memo. */
	private installWarmSnapshot(path: string, payload: CensusSnapshotPayload, snapshot: PersistedRecommendationCensus): void {
		try {
			const stat = statSync(path);
			if (stat.mtimeMs !== payload.mtimeMs || stat.size !== payload.size) return;
		} catch {
			return;
		}

		const memoized = this.memoized;
		if (memoized?.path === path && memoized.mtimeMs === payload.mtimeMs && memoized.size === payload.size) return;

		this.memoized = { path, mtimeMs: payload.mtimeMs, size: payload.size, snapshot };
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
				version: CENSUS_SNAPSHOT_VERSION,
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
