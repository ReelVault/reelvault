import { systemResourcesService } from "@/config/system-resources.service";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { groupBy } from "@/utils/array/array.utils";
import { createSemaphore, detach } from "@/utils/async/promise.utils";
import { errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { SidecarMetadataStorageService } from "./sidecar-metadata-storage.service";
import { sidecarMetadataWriter } from "./sidecar-metadata-writer.runtime";

/**
 * Re-writes sidecar documents after a metadata/season/episode mutation so
 * `sidecar` and `database_and_sidecar` storage modes stay in sync (previously
 * sidecars were only written once, at ingest).
 *
 * All media files of one title are passed in a single `saveLibraryMedia` call,
 * which is what makes its internal `savedSeries`/`savedSeasons` dedup apply —
 * the ingest path called it per file and lost the cross-file dedup.
 */
class SidecarSyncService {
	readonly serviceName = "SidecarSyncService";
	readonly logger = createLogger("SidecarSyncService");

	private readonly storage = new SidecarMetadataStorageService(sidecarMetadataWriter);
	/**
	 * In-flight sync per metadataId — a second request schedules one re-run
	 * instead of a parallel write. A plain Map, not a bounded LRU cache: the
	 * shutdown drain must see every queued run, and an LRU eviction while a run
	 * still waits for the semaphore would hide it from the drain.
	 */
	private readonly inFlight = new Map<string, Promise<void>>();
	private readonly rerunRequested = new Set<string>();
	/** Bounds how many titles rewrite sidecars at once during a catalog-wide refresh. */
	private readonly semaphore = createSemaphore(() => systemResourcesService.getIoConcurrency());
	/** Latched by the shutdown drain: no new title is accepted after it. */
	private isDraining = false;

	/**
	 * Queues a sidecar rewrite for one title. Concurrent requests for the same
	 * title coalesce (one in-flight sync plus at most one re-run), and a global
	 * semaphore bounds parallelism: a catalog refresh used to fire one unbounded
	 * sync per title.
	 */
	scheduleSync(metadataId: string): void {
		if (this.isDraining) {
			// Shutdown started: the drain only owns what was accepted before it. A run
			// started now would outlive the drain and could write after the database closes.
			this.logger.debug("Sidecar sync skipped during shutdown", { metadataId });

			return;
		}

		this.enqueueSync(metadataId);
	}

	/**
	 * Stops accepting new titles and waits until every queued or running rewrite
	 * has been written, including the one re-run a run schedules when its data
	 * changed while it was reading. Runs as a shutdown step before the database closes.
	 */
	async drain(): Promise<void> {
		this.isDraining = true;
		// Re-check after every settle: a finished run may have enqueued its re-run.
		while (this.inFlight.size > 0) {
			await Promise.allSettled(this.inFlight.values());
		}
	}

	/** Queues one run, or one re-run when the title is already running. */
	private enqueueSync(metadataId: string): void {
		if (this.inFlight.has(metadataId)) {
			// Data may change again while the current run reads - ask for one re-run.
			this.rerunRequested.add(metadataId);

			return;
		}

		const run = this.runQueued(metadataId);
		this.inFlight.set(metadataId, run);
		detach(run);
	}

	private async runQueued(metadataId: string): Promise<void> {
		try {
			await this.semaphore.run(() => this.syncForMetadata(metadataId));
		} catch (error) {
			this.logger.warn("Sidecar sync failed", { metadataId, error: errorMessage(error) });
		} finally {
			this.inFlight.delete(metadataId);
			// The re-run belongs to the accepted work, so it is queued even during the drain.
			if (this.rerunRequested.delete(metadataId)) this.enqueueSync(metadataId);
		}
	}

	async syncForMetadata(metadataId: string): Promise<void> {
		await runSafely(this, "syncForMetadata", async () => {
			const mediaFiles = await mediaRepository.findSidecarFilesByMetadataId(metadataId);
			if (mediaFiles.length === 0) return;

			const byLibrary = groupBy(mediaFiles, (mediaFile) => mediaFile.libraryId);
			for (const [libraryId, libraryMediaFiles] of byLibrary) {
				const library = await librariesRepository.findSidecarStorageLibrary(libraryId);
				if (!library) continue;

				await this.storage.saveLibraryMedia(library, libraryMediaFiles);
			}
		});
	}
}

export const sidecarSyncService = new SidecarSyncService();
