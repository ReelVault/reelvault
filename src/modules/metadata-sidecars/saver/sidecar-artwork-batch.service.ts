import type { SidecarStorageLibrary, SidecarStorageMediaFile } from "@/modules/metadata-sidecars/sidecar.types";
import { errorMessage } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { detach } from "@/utils/promise.utils";

/** Bounds a pending scan window: a full 13k-episode scan never holds more than this many files. */
const DEFAULT_MAX_FILES = 512;
/** Short window so files completed by concurrent ingest tasks share one artwork pass. */
const DEFAULT_FLUSH_WINDOW_MS = 50;

export type SaveLibraryMedia = (library: SidecarStorageLibrary, mediaFiles: SidecarStorageMediaFile[]) => Promise<unknown>;

interface PendingGroup {
	readonly library: SidecarStorageLibrary;
	readonly mediaFiles: SidecarStorageMediaFile[];
}

interface Waiter {
	resolve(): void;
	reject(error: unknown): void;
}

export interface SidecarArtworkBatchOptions {
	readonly save: SaveLibraryMedia;
	readonly maxFiles?: number | undefined;
	readonly flushWindowMs?: number | undefined;
}

/** Identity of the artwork a media file owns — one thumb per episode, one shared series/season set. */
function artworkTargetKey(file: SidecarStorageMediaFile): string {
	if (file.movieId) return `movie:${file.movieId}:${file.filePath}`;

	return `episode:${file.episodeId ?? ""}:${file.filePath}`;
}

/**
 * Accumulates the sidecar saves of one scan window and writes each artwork
 * target once. `saveLibraryMedia` dedupes the series/season documents and their
 * poster/backdrop exports across the whole batch; without it every ingest task
 * saves one file and only the export-stamp cache stands between a full scan and
 * tens of thousands of repeated stats and re-encodes.
 *
 * `enqueue` resolves only after the batch has written the file's artwork, so the
 * caller's `markSidecarWritten` never runs ahead of the file write.
 */
export class SidecarArtworkBatch {
	private readonly logger = createLogger("SidecarArtworkBatch");
	private readonly save: SaveLibraryMedia;
	private readonly maxFiles: number;
	private readonly flushWindowMs: number;
	private readonly pending = new Map<SidecarStorageLibrary, PendingGroup>();
	private readonly targets = new Set<string>();
	private readonly targetWaits = new Map<string, Promise<void>>();
	private readonly waiters = new Map<string, Waiter>();
	private timer: Timer | undefined;
	private flushing: Promise<void> | undefined;
	private pendingCount = 0;

	constructor(options: SidecarArtworkBatchOptions) {
		this.save = options.save;
		this.maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
		this.flushWindowMs = options.flushWindowMs ?? DEFAULT_FLUSH_WINDOW_MS;
	}

	get size(): number {
		return this.pendingCount;
	}

	/** Queues one file's sidecars and resolves after the batch writes them. */
	async enqueue(library: SidecarStorageLibrary, mediaFiles: readonly SidecarStorageMediaFile[]): Promise<void> {
		if (mediaFiles.length === 0) return;

		let group = this.pending.get(library);
		if (!group) {
			group = { library, mediaFiles: [] };
			this.pending.set(library, group);
		}
		const waits: Array<Promise<void>> = [];
		for (const file of mediaFiles) {
			const key = artworkTargetKey(file);
			const existing = this.targetWaits.get(key);
			if (existing) {
				waits.push(existing);
				continue;
			}

			const wait = Promise.withResolvers<void>();
			this.targetWaits.set(key, wait.promise);
			this.waiters.set(key, { resolve: wait.resolve, reject: wait.reject });
			this.targets.add(key);
			group.mediaFiles.push(file);
			this.pendingCount++;
			waits.push(wait.promise);
		}
		if (this.pendingCount === 0) return;

		// Keep the timer referenced: a caller awaiting the batch must not let the
		// event loop exit before the write it depends on.
		this.timer ??= setTimeout(() => detach(this.flush()), this.flushWindowMs);
		if (this.pendingCount >= this.maxFiles) detach(this.flush());

		await Promise.all(waits);
	}

	/** Writes every queued group once; a failing group rejects only its own waiters. */
	async flush(): Promise<void> {
		// Serialize flushes so a timer and an explicit shutdown never write the
		// same target from two snapshots at once.
		while (this.flushing !== undefined) await this.flushing;

		const run = async (): Promise<void> => {
			const groups = [...this.pending.values()];
			this.pending.clear();
			this.targets.clear();
			this.pendingCount = 0;
			if (this.timer !== undefined) {
				clearTimeout(this.timer);
				this.timer = undefined;
			}

			for (const group of groups) {
				const keys = group.mediaFiles.map(artworkTargetKey);
				try {
					await this.save(group.library, group.mediaFiles);
					for (const key of keys) this.settle(key, undefined);
				} catch (error) {
					this.logger.warn("Sidecar artwork batch write failed", {
						fileCount: group.mediaFiles.length,
						error: errorMessage(error),
					});
					for (const key of keys) this.settle(key, error);
				}
			}
		};

		const current = run();
		this.flushing = current;
		try {
			await current;
		} finally {
			this.flushing = undefined;
		}
	}

	private settle(key: string, error: unknown): void {
		const waiter = this.waiters.get(key);
		this.waiters.delete(key);
		this.targetWaits.delete(key);
		if (!waiter) return;
		if (error === undefined) waiter.resolve();
		else waiter.reject(error);
	}
}
