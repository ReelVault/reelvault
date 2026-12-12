import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { parseHlsBuffer, parseHlsBufferWithRewrite } from "@/modules/streaming/buffer/hls-buffer.utils";
import type { HlsBufferAnalysis } from "@/modules/streaming/streaming.types";
import { withTimeout } from "@/utils/async/promise.utils";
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
}

interface CacheEntry {
	stats: PlaylistStats;
	segmentDuration: number;
	generation: number | undefined;
	views: PlaylistViews;
}

const DEFAULT_MAX_ENTRIES = 512;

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
 * by MemoryCache. A file read failure is returned (not thrown) so both callers
 * can keep their own error policy.
 */
export class PlaylistFileCache {
	private readonly entries: MemoryCache<CacheEntry>;
	private readonly dependencies: PlaylistFileCacheDependencies;

	constructor(dependencies: Partial<PlaylistFileCacheDependencies> = {}) {
		this.dependencies = {
			getStats: (path) => getFileStats(path),
			readFile: (path) => getBunFile(path),
			maxEntries: DEFAULT_MAX_ENTRIES,
			...dependencies,
		};
		this.entries = new MemoryCache({ ttlMs: -1, maxSize: this.dependencies.maxEntries });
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
			playlist: new Blob([rewritten ?? rewriteSegmentUris(raw, generation)], { type: "application/x-mpegURL" }),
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
