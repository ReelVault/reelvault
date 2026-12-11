import { MINUTE } from "@/config/server/server.constants";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { fileStatSignature, getFileStats } from "@/utils/filesystem/file.utils";

interface ServiceDependencies {
	getStats: (path: string) => Promise<{ size: number; mtimeMs: number } | null>;
}

const defaultDependencies: ServiceDependencies = {
	getStats: (path) => getFileStats(path),
};

export class SourceVersionCache {
	private readonly versions = new MemoryCache<string>({ ttlMs: 5 * MINUTE, maxSize: 2000, name: "image-source-version" });
	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	/**
	 * Version stamp derived from the source file's (size, mtime) so a replaced
	 * source never gets served from a cache entry keyed by its previous content.
	 */
	async read(sourcePath: string): Promise<string> {
		return await this.versions.getOrSet(sourcePath, async () => {
			const stats = await this.dependencies.getStats(sourcePath);

			return stats ? fileStatSignature(stats) : "0";
		});
	}

	/** Drops the stamp of a source rewritten in place, so the next read re-stats it. */
	invalidate(sourcePath: string): void {
		this.versions.delete(sourcePath);
	}
}

export const sourceVersionCache = new SourceVersionCache();
