import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { systemResourcesService } from "@/config/system-resources.service";
import { forgetImageVariant } from "@/modules/images/image-variant.cache";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { deleteFile, getFileStats } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";

// Bounded on-disk variants cache: oldest entries beyond the RAM-scaled cap are
// removed after each RECHECK_WRITES-th cache write.
const IMAGE_CACHE_RECHECK_WRITES = 500;

interface ServiceDependencies {
	listDirectory: (path: string) => Promise<string[]>;
	getStats: (path: string) => Promise<{ mtimeMs: number } | null>;
	deleteFile: (path: string) => Promise<boolean>;
	getIoConcurrency: () => number;
	/** Max cached entries; injected so tests pin the cap instead of reading host RAM. */
	getMaxEntries: () => number;
	/** Drops the in-memory response descriptor of a deleted cache file; the variant key is its file name. */
	forgetVariant: (variantKey: string) => void;
}

const defaultDependencies: ServiceDependencies = {
	listDirectory: (path) => readdir(path),
	getStats: (path) => getFileStats(path),
	deleteFile: (path) => deleteFile(path),
	getIoConcurrency: () => systemResourcesService.getIoConcurrency(),
	getMaxEntries: () => systemResourcesService.getRamScaled(64, 1000, 20_000),
	forgetVariant: (variantKey) => forgetImageVariant(variantKey),
};

export class ImageCacheEviction {
	readonly serviceName = "ImageCacheEviction";
	readonly logger = createLogger("ImageCacheEviction");

	private readonly dependencies: ServiceDependencies;
	private writesSinceLastSweep = 0;
	/**
	 * Per-directory FIFO of cached file names, oldest first. The sweep only
	 * needs the oldest names, so tracking write order avoids stat'ing every file
	 * on every sweep (a full readdir + stat of a 5k–10k cache on a NAS/SD card is
	 * the dominant cost of the image path).
	 */
	private readonly tracked = new Map<string, Set<string>>();
	/** Directories whose pre-existing contents have been reconciled once. */
	private readonly reconciled = new Set<string>();

	constructor(dependencies: Partial<ServiceDependencies> = {}) {
		this.dependencies = { ...defaultDependencies, ...dependencies };
	}

	/** Drops the FIFO of a directory whose files were removed outside the sweep; the next sweep reconciles it again. */
	forget(cacheDir: string): void {
		this.tracked.delete(cacheDir);
		this.reconciled.delete(cacheDir);
	}

	/** Records a cache write so FIFO eviction can order it without filesystem stats. */
	recordWrite(cacheDir: string, fileName: string): void {
		let names = this.tracked.get(cacheDir);
		if (!names) {
			names = new Set<string>();
			this.tracked.set(cacheDir, names);
		}

		// Re-insert so a rewritten file moves to the newest slot: Set.add leaves an
		// existing member in place, so a hot file rewritten after an early write
		// would keep its old position and be evicted by the next sweep.
		names.delete(fileName);
		names.add(fileName);
	}

	async evictIfDue(cacheDir: string): Promise<void> {
		this.writesSinceLastSweep++;
		if (this.writesSinceLastSweep < IMAGE_CACHE_RECHECK_WRITES) return;

		this.writesSinceLastSweep = 0;

		// The first sweep in this process must discover files left by earlier
		// runs; subsequent sweeps evict the tracked write order directly.
		if (!this.reconciled.has(cacheDir)) {
			// Mark reconciled only after a successful pass: a transient EACCES or
			// mount loss must not disable cache eviction for the process lifetime.
			await this.reconcile(cacheDir);
			this.reconciled.add(cacheDir);

			return;
		}

		await this.evictTracked(cacheDir);
	}

	/** One-off readdir + stat pass that trims pre-existing files and seeds the FIFO. */
	private async reconcile(cacheDir: string): Promise<void> {
		const maxEntries = this.dependencies.getMaxEntries();
		const names = await this.dependencies.listDirectory(cacheDir);
		const stats = await mapConcurrent(names, this.dependencies.getIoConcurrency(), async (name) => {
			const path = join(cacheDir, name);
			const fileStat = await this.dependencies.getStats(path);

			return { name, path, mtimeMs: fileStat?.mtimeMs ?? 0 };
		});
		const sorted = stats.toSorted((a, b) => a.mtimeMs - b.mtimeMs);
		const excessLength = Math.max(0, sorted.length - maxEntries);
		const excess = sorted.slice(0, excessLength);
		if (excess.length > 0) {
			await mapConcurrent(excess, this.dependencies.getIoConcurrency(), (entry) => this.dependencies.deleteFile(entry.path));
			for (const entry of excess) this.dependencies.forgetVariant(entry.name);
			this.logger.debug("Evicted stale optimized-image cache entries", { evicted: excess.length, kept: maxEntries });
		}

		// Seed oldest-first so later FIFO eviction keeps the same recency order.
		const tracked = new Set<string>();
		for (const entry of sorted.slice(excessLength)) tracked.add(entry.name);
		// Writes recorded while the listing ran are newer than what it returned, so they go last.
		for (const name of this.tracked.get(cacheDir) ?? []) {
			tracked.delete(name);
			tracked.add(name);
		}
		this.tracked.set(cacheDir, tracked);
	}

	/** Steady-state eviction: delete the oldest tracked names, no filesystem stats. */
	private async evictTracked(cacheDir: string): Promise<void> {
		const maxEntries = this.dependencies.getMaxEntries();
		const tracked = this.tracked.get(cacheDir);
		if (!tracked || tracked.size <= maxEntries) return;

		const excess = tracked.size - maxEntries;
		const toEvict: string[] = [];
		for (const name of tracked) {
			if (toEvict.length >= excess) break;
			toEvict.push(name);
		}

		await mapConcurrent(toEvict, this.dependencies.getIoConcurrency(), (name) => this.dependencies.deleteFile(join(cacheDir, name)));
		for (const name of toEvict) {
			tracked.delete(name);
			this.dependencies.forgetVariant(name);
		}
		this.logger.debug("Evicted stale optimized-image cache entries", { evicted: toEvict.length, kept: maxEntries });
	}
}

export const imageCacheEviction = new ImageCacheEviction();
