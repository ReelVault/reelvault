import { systemResourcesService } from "@/config/system-resources.service";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { assertFound } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

import { findIgnoredLocalAssets } from "./files/ignored-assets.diagnostics";

/** Assets found by a recursive library-root walk — same shape as one root's result. */
type IgnoredAssets = Awaited<ReturnType<typeof findIgnoredLocalAssets>>;
const ASSETS_CACHE_TTL_MS = 30_000;

class SidecarAssetsService {
	readonly serviceName = "SidecarAssetsService";
	readonly logger = createLogger("SidecarAssetsService");

	// The walk is expensive and the result is only advisory; a short TTL absorbs
	// repeated admin refreshes.
	private readonly cache = new MemoryCache<IgnoredAssets>({ name: "library-sidecar-assets", ttlMs: ASSETS_CACHE_TTL_MS, maxSize: 128 });

	async getIgnoredAssets(libraryId: string): Promise<IgnoredAssets> {
		return await this.cache.getOrSet(libraryId, async () => {
			const library = await librariesRepository.findByIdForRead(libraryId, { fields: "id,paths.path" });
			assertFound(library, "Library", libraryId);
			const assets = await mapConcurrent(
				library.paths,
				systemResourcesService.getIoConcurrency(),
				async (path) => await findIgnoredLocalAssets(path.path),
			);

			return assets.flat();
		});
	}
}

export const sidecarAssetsService = new SidecarAssetsService();
