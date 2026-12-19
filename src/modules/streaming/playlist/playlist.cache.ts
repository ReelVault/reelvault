import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { parseHlsBuffer, parseHlsBufferWithRewrite } from "@/modules/streaming/buffer/hls-buffer.utils";
import type { HlsBufferAnalysis } from "@/modules/streaming/streaming.types";
import { withTimeout } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { getBunFile, getFileStats } from "@/utils/filesystem/file.utils";

interface PlaylistStats {
	mtimeMs: number;
	size: number;
}

export interface PlaylistFileReader {
	text(): Promise<string>;
}

/** All views derived from one read of a playlist file. */
export interface PlaylistViews {
	raw: string;
	playlist: Blob;
	analysis: HlsBufferAnalysis;
}

export type PlaylistFileReadResult = ({ ok: true } & PlaylistViews) | { ok: false; error: unknown; analysis: HlsBufferAnalysis };

interface PlaylistFileCacheDependencies {
	getStats: (path: string) => Promise<PlaylistStats | null>;
	readFile: (path: string) => PlaylistFileReader;
	maxEntries: number;
	maxWeight: number;
	resources: Pick<SystemResourcesService, "getRamScaled">;
}

interface CacheEntry {
	stats: PlaylistStats;
	segmentDuration: number;
	generation: number | undefined;
	views: PlaylistViews;
}

const DEFAULT_MAX_ENTRIES = 512;

/** Fixed heap per entry beyond its payloads: the cache entry, views and analysis objects and their arrays. */
const PLAYLIST_ENTRY_OVERHEAD_BYTES = 512;
/**
 * Heap allowance per parsed segment or buffer range. Measured on Bun/JSC
 * (200 entries × 1,800 segments, `Bun.gc` heap delta): a segment object with
 * its array slot retains ~58 B, charged here as 64 B; ranges are the same
 * object class and take the same charge.
 */
const PLAYLIST_ANALYSIS_ITEM_BYTES = 64;

/**
 * Retained heap of one entry's views, on the basis the entry actually holds:
 * the raw text, the rewritten Blob and the parsed analysis. The raw text is
 * charged its UTF-8 byte length, which is an upper bound on its JSC heap
 * width (1 B per code unit while the text stays Latin-1, 2 B once any code
 * unit exceeds U+00FF — never more than the UTF-8 length); the Blob is
 * charged its exact byte size. Against the measured 1,800-segment entry
 * this weighs ~245 KiB against ~234 KiB retained.
 */
export function weighPlaylistViews(views: PlaylistViews): number {
	return (
		PLAYLIST_ENTRY_OVERHEAD_BYTES +
		Buffer.byteLength(views.raw, "utf8") +
		views.playlist.size +
		(views.analysis.segments.length + views.analysis.ranges.length) * PLAYLIST_ANALYSIS_ITEM_BYTES
	);
}

/**
 * Total weighed bytes the playlist cache may retain: 4 MiB per GiB of RAM —
 * 8 MiB at 2 GiB, 16 MiB at 4 GiB, capped at 32 MiB from 8 GiB (unknown RAM
 * takes the 8 MiB floor). One 1,800-segment entry weighs ~245 KiB, so even
 * the floor holds ~33 of them and the cap ~133 — far beyond the handful of
 * live sessions the reaper leaves cached — while the old count-only bound
 * retained 512 entries (~70-117 MiB measured) regardless of installed RAM.
 */
export function playlistCacheByteBudget(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(4 * MIB, 8 * MIB, 32 * MIB);
}

function withGeneration(uri: string, generation?: number): string {
	if (generation === undefined) return uri;

	return `${uri}${uri.includes("?") ? "&" : "?"}g=${generation}`;
}

/**
 * ffmpeg's `-hls_base_url` prefixes the segment URIs but not the fMP4 init
 * filename, so the raw manifest points at `init.mp4` — a URL the session API
 * does not serve. Remap it onto the segments route, which already handles the
 * init segment. A seek restarts ffmpeg at the same segment names with new
 * bytes, so every URI (the init `URI=` attribute and each segment line) is
 * cache-busted by the session generation: a browser holding an old segment
 * URL can never serve those bytes for the new one.
 *
 * This two-pass rewrite is the fallback for the playlist shapes the fused
 * parse-and-rewrite scan (`parseHlsBufferWithRewrite`) does not reproduce;
 * the cache miss normally uses that single scan.
 */
function rewriteSegmentUris(playlist: string, generation?: number): string {
	return playlist
		.replaceAll(/URI="([^"]+)"/g, (_whole, uri: string) => {
			const segmentUri = uri === "init.mp4" ? "segments/init.mp4" : uri;

			return `URI="${withGeneration(segmentUri, generation)}"`;
		})
		.replaceAll(/^([^#\s][^\r\n]*)$/gm, (_whole, uri: string) => withGeneration(uri, generation));
}

/**
 * One stat + one read of the HLS playlist per (mtime, size, generation) version,
 * returning the raw text, the rewritten Blob and the parsed buffer analysis
 * together. Freshness is the file's (mtimeMs, size) plus the session generation
 * — unchanged stats never re-read the file (playlists grow with the encode),
 * but a seek bump always rewrites the segment URLs — and entries are bounded/LRU-evicted
 * by MemoryCache by count and by weighed bytes. There is no TTL: the session
 * reaper invalidates the entry when it releases the session after inactivity
 * (90 s by default), so live entries are exactly the active sessions and the
 * byte budget only bounds the worst case. A file read failure is returned
 * (not thrown) so both callers can keep their own error policy.
 */
export class PlaylistFileCache {
	private readonly entries: MemoryCache<CacheEntry>;
	private readonly dependencies: PlaylistFileCacheDependencies;

	constructor(dependencies: Partial<PlaylistFileCacheDependencies> = {}) {
		this.dependencies = {
			getStats: (path) => getFileStats(path),
			readFile: (path) => getBunFile(path),
			maxEntries: DEFAULT_MAX_ENTRIES,
			maxWeight: dependencies.maxWeight ?? playlistCacheByteBudget(dependencies.resources ?? systemResourcesService),
			resources: dependencies.resources ?? systemResourcesService,
			...dependencies,
		};
		this.entries = new MemoryCache<CacheEntry>({
			ttlMs: -1,
			maxSize: this.dependencies.maxEntries,
			maxWeight: this.dependencies.maxWeight,
			weigh: (entry) => weighPlaylistViews(entry.views),
		});
	}

	async read(sessionId: string, playlistPath: string, segmentDuration: number, generation?: number): Promise<PlaylistFileReadResult> {
		const stats = await this.dependencies.getStats(playlistPath);
		const cached = this.entries.get(sessionId);
		if (
			cached &&
			stats &&
			cached.segmentDuration === segmentDuration &&
			cached.generation === generation &&
			cached.stats.mtimeMs === stats.mtimeMs &&
			cached.stats.size === stats.size
		) {
			return { ok: true, ...cached.views };
		}

		let raw: string;
		try {
			raw = await withTimeout(this.dependencies.readFile(playlistPath).text(), FS_STAT_TIMEOUT_MS, `read playlist ${playlistPath}`);
		} catch (error) {
			return { ok: false, error, analysis: parseHlsBuffer("", segmentDuration) };
		}

		const { analysis, rewritten } = parseHlsBufferWithRewrite(raw, segmentDuration, generation);
		const views: PlaylistViews = {
			raw,
			playlist: new Blob([rewritten ?? rewriteSegmentUris(raw, generation)], { type: "application/vnd.apple.mpegurl" }),
			analysis,
		};
		if (stats) this.entries.set(sessionId, { stats, segmentDuration, generation, views });

		return { ok: true, ...views };
	}

	invalidate(sessionId: string): void {
		this.entries.delete(sessionId);
	}

	clear(): void {
		this.entries.clear();
	}
}

/** Shared instance so the playlist service and the streaming manager see one cache. */
export const playlistFileCache = new PlaylistFileCache();
