import { MINUTE } from "@/config/server/server.constants";
import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import type { SubtitleContent } from "./subtitle-content.resolver";

/**
 * Resolved subtitle payloads, keyed by (subtitle id, row revision). A row
 * update changes the revision, so a stale rendition can never be served even
 * if an invalidation was missed. Tracks larger than the byte budget are still
 * streamed from disk, just not buffered in this cache.
 */
const CONTENT_CACHE_MAX_ENTRIES = 256;
const CONTENT_CACHE_TTL_MS = 10 * MINUTE;
const KEY_SEPARATOR = "\u0000";
/** VTT/SRT text is held as UTF-16 on the heap, twice its on-disk UTF-8 size. */
const HEAP_BYTES_PER_FILE_BYTE = 2;

interface CachedContent {
	content: SubtitleContent;
	byteLength: number;
}

function revisionKey(id: string, revision: number | undefined): string {
	return `${id}${KEY_SEPARATOR}${revision ?? 0}`;
}

export interface SubtitleContentCacheOptions {
	readonly resources?: Pick<SystemResourcesService, "getRamScaled">;
	readonly maxBytes?: number;
}

export class SubtitleContentCache {
	private readonly latestKeyById = new Map<string, string>();
	private readonly entries: MemoryCache<CachedContent>;

	constructor(options: SubtitleContentCacheOptions = {}) {
		const resources = options.resources ?? systemResourcesService;
		// 4 MiB per GiB: 16 MiB at 2 GiB, 32 MiB at 8 GiB, 64 MiB at 32 GiB.
		const maxBytes = options.maxBytes ?? resources.getRamScaled(4 * MIB, 16 * MIB, 64 * MIB);
		this.entries = new MemoryCache<CachedContent>({
			ttlMs: CONTENT_CACHE_TTL_MS,
			maxSize: CONTENT_CACHE_MAX_ENTRIES,
			maxWeight: maxBytes,
			weigh: (entry) => entry.byteLength * HEAP_BYTES_PER_FILE_BYTE,
			name: "subtitles.content",
			onEvict: (key) => {
				const id = key.slice(0, key.indexOf(KEY_SEPARATOR));
				if (this.latestKeyById.get(id) === key) this.latestKeyById.delete(id);
			},
		});
	}

	async getOrSet(id: string, revision: number | undefined, load: () => Promise<SubtitleContent>): Promise<SubtitleContent> {
		const key = revisionKey(id, revision);
		const cached = this.entries.get(key);
		if (cached) return cached.content;

		const previous = this.latestKeyById.get(id);
		if (previous && previous !== key) this.entries.delete(previous);

		const entry = await this.entries.getOrSet(key, async () => {
			const content = await load();

			return { content, byteLength: content.file.size };
		});
		this.latestKeyById.set(id, key);

		return entry.content;
	}

	/** Drops the resolved payload after a row update or delete, which invalidates its revision. */
	invalidate(id: string): void {
		const key = this.latestKeyById.get(id);
		if (key) this.entries.delete(key);
		this.latestKeyById.delete(id);
	}
}

export const subtitleContentCache = new SubtitleContentCache();
