import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { HOUR } from "@/config/server/server.constants";
import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { createHash } from "@/utils/crypto/crypto.utils";
import { createDirectory, directoryExists } from "@/utils/filesystem/directory.utils";
import { writeFileAtomic } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

import {
	DISCOVER_SNAPSHOT_INACTIVE_TTL_MS,
	DISCOVER_SNAPSHOT_MAX_BYTES,
	DISCOVER_SNAPSHOT_PREFIX,
	DISCOVER_SNAPSHOT_SWEEP_MAX_ENTRIES,
	DISCOVER_SNAPSHOT_VERSION,
	type DiscoverSnapshot,
	type DiscoverView,
} from "./discover-snapshot.types";
import {
	type DiscoverSnapshotRead,
	type DiscoverSnapshotWorkerRequest,
	type DiscoverSnapshotWorkerResponse,
	MEMORY_HEAP_FACTOR,
	readDiscoverSnapshot,
	serializeView,
} from "./discover-snapshot.utils";

/**
 * A snapshot below this size parses fast enough that a worker round trip would
 * cost more latency than the stall it removes (the parse is ~1.3 ms at 128 KiB).
 * Lengths are characters, a lower bound on the UTF-8 bytes the file cap counts.
 */
export const DISCOVER_SNAPSHOT_WORKER_MIN_LENGTH = 128 * 1024;

/** A read worker that never answers within this budget loses its request; the caller falls back to the inline read. */
const WORKER_READ_TIMEOUT_MS = 30_000;

/** An idle worker is terminated this long after its last read, so a one-off read does not retain it for the process life. */
const WORKER_IDLE_TIMEOUT_MS = 120_000;

export function snapshotCacheBudgets(resources: Pick<SystemResourcesService, "getRamScaled">): { maxWeight: number; maxSize: number } {
	return {
		// 2 MiB per GiB: 4 MiB at 2 GiB, 16 MiB at 8 GiB and above.
		maxWeight: resources.getRamScaled(2 * MIB, 4 * MIB, 16 * MIB),
		maxSize: resources.getRamScaled(1, 4, 16),
	};
}

/**
 * Encodes one candidate from a single serialization: the checksum and the
 * heap weight reuse the string embedded in the envelope body. Concatenating
 * the JSON-stringified envelope fields around it, in literal order, is
 * byte-identical to `JSON.stringify(envelope, dateReplacer)`.
 */
function encodeSnapshotCandidate(
	profileId: string,
	candidate: DiscoverView,
	dirty: boolean,
	generatedAt: number,
): { body: string; checksum: string; weight: number } {
	const viewJson = serializeView(candidate);
	const checksum = createHash("sha256").update(viewJson).digest("hex");
	const body =
		`{"version":${JSON.stringify(DISCOVER_SNAPSHOT_VERSION)},` +
		`"profileId":${JSON.stringify(profileId)},` +
		`"generatedAt":${JSON.stringify(new Date(generatedAt).toISOString())},` +
		`"checksum":${JSON.stringify(checksum)},` +
		`"dirty":${JSON.stringify(dirty)},` +
		`"view":${viewJson}}`;
	const weight = Buffer.byteLength(viewJson, "utf8") * MEMORY_HEAP_FACTOR;

	return { body, checksum, weight };
}

function truncateView(view: DiscoverView, limit: number): DiscoverView {
	const recommendations = view.recommendations.slice(0, limit);
	const recommendedMovies = (view.recommendedMovies ?? []).slice(0, limit);
	const recommendedShows = (view.recommendedShows ?? []).slice(0, limit);
	const servedIds = new Set([...recommendations, ...recommendedMovies, ...recommendedShows].map((item) => item.id));

	return {
		recentlyAddedMovies: view.recentlyAddedMovies.slice(0, limit),
		recentlyAddedShows: view.recentlyAddedShows.slice(0, limit),
		recommendations,
		recommendedMovies,
		recommendedShows,
		recommendationReasons: (view.recommendationReasons ?? []).filter((reason) => servedIds.has(reason.metadataId)).slice(0, limit),
		trending: view.trending.slice(0, limit),
	};
}

const SHRINK_LIMITS = [25, 10, 5, 1] as const;

/** The slice of `Worker` the read drives, so a test can supply its own transport. */
export interface DiscoverSnapshotWorkerHandle {
	postMessage(message: DiscoverSnapshotWorkerRequest): void;
	terminate(): void;
	unref?(): void;
	addEventListener(type: "message", listener: (event: MessageEvent<DiscoverSnapshotWorkerResponse>) => void): void;
	addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
}

interface PendingSnapshotRead {
	resolve: (read: DiscoverSnapshotRead) => void;
	reject: (error: unknown) => void;
	timer: ReturnType<typeof setTimeout>;
}

function createSnapshotReadWorker(): DiscoverSnapshotWorkerHandle {
	return new Worker(new URL("./discover-snapshot.worker.ts", import.meta.url).href, { name: "discover-snapshot-read" });
}

/** The reply's discriminant is the only shape the store acts on; the payload is its own worker's. */
function isSnapshotRead(value: unknown): value is DiscoverSnapshotRead {
	return isRecord(value) && (value.status === "missing" || value.status === "checksum-mismatch" || value.status === "ok");
}

/**
 * Bounded on-disk and in-memory cache of full-size Discover views. Disk files are
 * versioned, checksummed and capped at 1 MiB; a torn or corrupt file is a miss,
 * never a request failure. Staleness is a flag, not a deletion, so invalidation
 * never blocks a write path with filesystem work.
 */
export interface DiscoverSnapshotStoreOptions {
	readonly resources?: Pick<SystemResourcesService, "getRamScaled">;
	readonly maxWeight?: number;
	readonly maxSize?: number;
	/** Worker factory, so tests can drive the read reply and its failure path; the default spawns the real read worker. */
	readonly createWorker?: (() => DiscoverSnapshotWorkerHandle) | undefined;
}

export class DiscoverSnapshotStore {
	private readonly logger = createLogger("DiscoverSnapshotStore");
	private readonly memory: MemoryCache<{ view: DiscoverView; generatedAt: number; weight: number }>;
	private readonly staleProfiles = new Set<string>();
	private readonly createWorker: () => DiscoverSnapshotWorkerHandle;
	private readonly pendingReads = new Map<number, PendingSnapshotRead>();
	private allProfilesDirty = false;
	private directoryProvider: () => string;
	private worker: DiscoverSnapshotWorkerHandle | null = null;
	private workerIdleTimer: ReturnType<typeof setTimeout> | null = null;
	private nextReadId = 0;
	/** Bumped whenever the memory cache is replaced or cleared, so a slow worker reply cannot overwrite newer state. */
	private revision = 0;

	constructor(directoryProvider: () => string = () => serverConfig.paths.cache, options: DiscoverSnapshotStoreOptions = {}) {
		this.directoryProvider = directoryProvider;
		this.createWorker = options.createWorker ?? createSnapshotReadWorker;
		const budgets = snapshotCacheBudgets(options.resources ?? systemResourcesService);
		this.memory = new MemoryCache<{ view: DiscoverView; generatedAt: number; weight: number }>({
			ttlMs: DISCOVER_SNAPSHOT_INACTIVE_TTL_MS,
			sweepIntervalMs: HOUR,
			maxSize: options.maxSize ?? budgets.maxSize,
			maxWeight: options.maxWeight ?? budgets.maxWeight,
			weigh: (value) => value.weight,
			name: "discover.snapshots",
		});
	}

	/** Test seam: point the singleton at an isolated directory without touching global settings. */
	setDirectory(directoryProvider: () => string): void {
		this.directoryProvider = directoryProvider;
	}

	/** Memory → disk lookup. A missing or corrupt disk file is reported as a miss. */
	async get(profileId: string): Promise<DiscoverSnapshot | null> {
		const cached = this.memory.get(profileId);
		if (cached) return { view: cached.view, generatedAt: cached.generatedAt, stale: this.isStale(profileId, cached.generatedAt) };

		const revision = this.revision;
		const read = await this.readValidated(profileId);

		if (read.status === "checksum-mismatch") {
			this.logger.warn("Discover snapshot checksum mismatch — rebuilding", { profileId });

			return null;
		}
		if (read.status === "missing") return null;

		// A put or clear during the read owns the memory cache now; this older view must not overwrite it.
		if (this.revision === revision) {
			this.memory.set(profileId, { view: read.view, generatedAt: read.generatedAt, weight: read.weight });
		}

		return { view: read.view, generatedAt: read.generatedAt, stale: read.dirty || this.isStale(profileId, read.generatedAt) };
	}

	/** Writes via a temp file and atomic rename, then warms the in-memory LRU. */
	async put(profileId: string, view: DiscoverView, dirty = false, generatedAt = Date.now()): Promise<void> {
		const envelope = this.fitToCap(profileId, view, dirty, generatedAt);

		// awaits: sequential — the directory must exist before the atomic rename into it
		await createDirectory(this.directoryProvider());
		await writeFileAtomic(this.snapshotPath(profileId), envelope.body, { chmod: 0o600 });

		this.revision += 1;
		this.memory.set(profileId, { view: envelope.view, generatedAt, weight: envelope.weight });
		if (dirty) this.staleProfiles.add(profileId);
		else this.staleProfiles.delete(profileId);
	}

	/** True when a write changed the inputs of this profile's view. */
	isStale(profileId: string, generatedAt: number): boolean {
		if (this.allProfilesDirty || this.staleProfiles.has(profileId)) return true;

		const hours = serverConfig.discover.recommendationRefreshHours;
		if (hours <= 0) return false;

		return generatedAt <= Date.now() - hours * HOUR;
	}

	markStale(profileId: string): void {
		this.staleProfiles.add(profileId);
	}

	/** A catalog/library write affects every profile's slate. */
	markAllStale(): void {
		this.allProfilesDirty = true;
	}

	/** Drops only the in-memory copy and the stale flag; the disk snapshot stays readable. */
	clearMemory(profileId?: string): void {
		this.revision += 1;
		if (profileId) {
			this.memory.delete(profileId);
			this.staleProfiles.delete(profileId);

			return;
		}

		this.memory.clear();
		this.staleProfiles.clear();
		this.allProfilesDirty = false;
	}

	/**
	 * Removes snapshot files whose profile no longer has enough activity.
	 * In-memory entries of inactive profiles are swept when they are marked
	 * dirty or older than the inactive TTL; fresh ones survive a sweep. Returns
	 * the number of disk files removed.
	 */
	async prune(activeProfileIds: readonly string[], now = Date.now()): Promise<number> {
		const directory = this.directoryProvider();
		if (!(await directoryExists(directory))) return 0;

		const active = new Set(activeProfileIds);
		const keep = new Set(activeProfileIds.map((profileId) => this.fileName(profileId)));
		const orphans = (await readdir(directory)).filter((name) => this.isSnapshotFile(name) && !keep.has(name));
		await mapConcurrent(orphans, systemResourcesService.getIoConcurrency(), async (name) => {
			await Bun.file(join(directory, name)).delete();
		});

		let swept = 0;
		for (const [profileId, snapshot] of this.memory.entries()) {
			if (active.has(profileId) || swept >= DISCOVER_SNAPSHOT_SWEEP_MAX_ENTRIES) continue;
			if (!this.staleProfiles.has(profileId) && now - snapshot.generatedAt < DISCOVER_SNAPSHOT_INACTIVE_TTL_MS) continue;

			this.memory.delete(profileId);
			this.staleProfiles.delete(profileId);
			swept += 1;
		}
		if (swept > 0) this.revision += 1;

		return orphans.length;
	}

	/** Age of every in-memory snapshot, for Prometheus reporting. */
	agesMs(): number[] {
		const now = Date.now();

		return this.memory.values().map((snapshot) => Math.max(0, now - snapshot.generatedAt));
	}

	/**
	 * Reads and validates one disk snapshot. The parse, schema check, badge map,
	 * re-serialization and checksum are one long synchronous pass, so a snapshot
	 * large enough to stall the loop is read by a worker; the inline read is the
	 * fallback (worker failure) and the path for small snapshots and worker
	 * threads, where blocking harms nothing.
	 */
	private async readValidated(profileId: string): Promise<DiscoverSnapshotRead> {
		const raw = await this.readDisk(profileId);
		if (Bun.isMainThread && raw.length >= DISCOVER_SNAPSHOT_WORKER_MIN_LENGTH) {
			try {
				return await this.readInWorker(raw, profileId);
			} catch (error) {
				this.logger.warn("Discover snapshot read worker failed; falling back to the inline read", { err: error });
			}
		}

		return readDiscoverSnapshot(raw, profileId);
	}

	private readInWorker(raw: string, profileId: string): Promise<DiscoverSnapshotRead> {
		const worker = this.ensureWorker();
		const id = ++this.nextReadId;
		this.clearWorkerIdleTimer();

		return new Promise<DiscoverSnapshotRead>((resolve, reject) => {
			const timer = setTimeout(() => this.terminateWorker(new Error("Discover snapshot read worker timed out")), WORKER_READ_TIMEOUT_MS);
			timer.unref();
			this.pendingReads.set(id, { resolve, reject, timer });
			try {
				const post = worker.postMessage.bind(worker);
				post({ id, raw, profileId });
			} catch (error) {
				this.terminateWorker(error);
			}
		});
	}

	private ensureWorker(): DiscoverSnapshotWorkerHandle {
		if (this.worker) return this.worker;

		const worker = this.createWorker();
		// An idle worker must not hold the process open.
		worker.unref?.();
		worker.addEventListener("message", (event) => this.onWorkerMessage(event));
		worker.addEventListener("error", (event) => this.onWorkerError(event));
		this.worker = worker;

		return worker;
	}

	private onWorkerMessage(event: MessageEvent<DiscoverSnapshotWorkerResponse>): void {
		const response: unknown = event.data;
		if (!isRecord(response) || typeof response.id !== "number" || !isSnapshotRead(response.read)) return;

		const pending = this.pendingReads.get(response.id);
		if (!pending) return;

		this.pendingReads.delete(response.id);
		clearTimeout(pending.timer);
		pending.resolve(response.read);
		this.scheduleWorkerIdleTermination();
	}

	private onWorkerError(event: ErrorEvent): void {
		this.terminateWorker(new Error(event.message || "Discover snapshot read worker failed"));
	}

	/** Retires the worker and fails every request queued on it; callers fall back to the inline read. */
	private terminateWorker(reason: unknown): void {
		const worker = this.worker;
		this.worker = null;
		this.clearWorkerIdleTimer();
		for (const pending of this.pendingReads.values()) {
			clearTimeout(pending.timer);
			pending.reject(reason);
		}
		this.pendingReads.clear();
		worker?.terminate();
	}

	private scheduleWorkerIdleTermination(): void {
		this.clearWorkerIdleTimer();
		if (this.pendingReads.size > 0) return;

		this.workerIdleTimer = setTimeout(() => {
			this.workerIdleTimer = null;
			this.worker?.terminate();
			this.worker = null;
		}, WORKER_IDLE_TIMEOUT_MS);
		this.workerIdleTimer.unref();
	}

	private clearWorkerIdleTimer(): void {
		if (!this.workerIdleTimer) return;

		clearTimeout(this.workerIdleTimer);
		this.workerIdleTimer = null;
	}

	private fitToCap(
		profileId: string,
		view: DiscoverView,
		dirty: boolean,
		generatedAt: number,
	): { view: DiscoverView; body: string; weight: number } {
		let chosen = view;
		let encoded = encodeSnapshotCandidate(profileId, chosen, dirty, generatedAt);
		if (Buffer.byteLength(encoded.body, "utf8") <= DISCOVER_SNAPSHOT_MAX_BYTES)
			return { view: chosen, body: encoded.body, weight: encoded.weight };

		for (const limit of SHRINK_LIMITS) {
			chosen = truncateView(view, limit);
			encoded = encodeSnapshotCandidate(profileId, chosen, dirty, generatedAt);
			if (Buffer.byteLength(encoded.body, "utf8") <= DISCOVER_SNAPSHOT_MAX_BYTES)
				return { view: chosen, body: encoded.body, weight: encoded.weight };
		}

		// Even one full relation set can exceed the cap on an extreme catalog: keep a
		// tiny dirty placeholder instead of an oversized file, and retry next refresh.
		chosen = truncateView(view, 0);
		encoded = encodeSnapshotCandidate(profileId, chosen, true, generatedAt);

		return { view: chosen, body: encoded.body, weight: encoded.weight };
	}

	private async readDisk(profileId: string): Promise<string> {
		try {
			return await Bun.file(this.snapshotPath(profileId)).text();
		} catch {
			return "";
		}
	}

	private isSnapshotFile(name: string): boolean {
		return name.startsWith(DISCOVER_SNAPSHOT_PREFIX) && name.endsWith(".json");
	}

	private fileName(profileId: string): string {
		const digest = createHash("sha256").update(profileId).digest("hex").slice(0, 32);

		return `${DISCOVER_SNAPSHOT_PREFIX}${digest}.json`;
	}

	private snapshotPath(profileId: string): string {
		return join(this.directoryProvider(), this.fileName(profileId));
	}
}

export const discoverSnapshotStore = new DiscoverSnapshotStore();
