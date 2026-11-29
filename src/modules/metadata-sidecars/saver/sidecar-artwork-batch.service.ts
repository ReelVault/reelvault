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
 */
export class SidecarArtworkBatch {
	private readonly logger = createLogger("SidecarArtworkBatch");
	private readonly save: SaveLibraryMedia;
	private readonly maxFiles: number;
	private readonly flushWindowMs: number;
	private readonly pending = new Map<SidecarStorageLibrary, PendingGroup>();
	private readonly targets = new Set<string>();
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

	/** Queues one file's sidecars without waiting for the disk write. */
	enqueue(library: SidecarStorageLibrary, mediaFiles: readonly SidecarStorageMediaFile[]): void {
		if (mediaFiles.length === 0) return;

		let group = this.pending.get(library);
		if (!group) {
			group = { library, mediaFiles: [] };
			this.pending.set(library, group);
		}
		for (const file of mediaFiles) {
			const key = artworkTargetKey(file);
			if (this.targets.has(key)) continue;

			this.targets.add(key);
			group.mediaFiles.push(file);
			this.pendingCount++;
		}
		if (this.pendingCount === 0) return;

		if (this.timer === undefined) {
			this.timer = setTimeout(() => detach(this.flush()), this.flushWindowMs);
			this.timer.unref();
		}
		if (this.pendingCount >= this.maxFiles) detach(this.flush());
	}

	/** Writes every queued group once; a failing group cannot drop the others. */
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
				try {
					await this.save(group.library, group.mediaFiles);
				} catch (error) {
					this.logger.warn("Sidecar artwork batch write failed", {
						fileCount: group.mediaFiles.length,
						error: errorMessage(error),
					});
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
}
