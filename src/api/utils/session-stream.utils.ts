import { playlistService } from "@/modules/streaming/playlist/playlist.service";
import { segmentService } from "@/modules/streaming/segments/segment.service";
import { byteRangeResponse } from "@/utils/http/http-range.utils";

/** The slice of the Bun server the playlist route needs; `null` on the in-process `app.handle()` path. */
export interface PlaylistRequestTimeout {
	timeout(request: Request, seconds: number): void;
}

/** Bun's maximum idle timeout, granted to playlist and segment requests: both can block while ffmpeg produces media. */
const STREAM_REQUEST_TIMEOUT_SECONDS = 255;

/**
 * Serves the HLS manifest of a live session. The owner route and the cast route share this, so both answer with the same headers.
 */
export async function serveSessionPlaylist(
	sessionId: string,
	request: Request,
	set: { headers: Record<string, unknown> },
	server: PlaylistRequestTimeout | null,
): Promise<Blob> {
	server?.timeout(request, STREAM_REQUEST_TIMEOUT_SECONDS);
	set.headers["Content-Type"] = "application/vnd.apple.mpegurl";
	set.headers["Cache-Control"] = "no-store";

	return await playlistService.get(sessionId, request.signal);
}

/**
 * Serves one HLS segment of a live session: the requested byte range when the client asks for one, otherwise the whole segment.
 * The owner route and the cast route share this, so both answer with the same headers.
 */
export async function serveSessionSegment(
	sessionId: string,
	segment: string,
	request: Request,
	set: { headers: Record<string, unknown> },
	server: PlaylistRequestTimeout | null = null,
): Promise<Blob | Response> {
	server?.timeout(request, STREAM_REQUEST_TIMEOUT_SECONDS);
	// The playlist (no-store) cache-busts every segment URI with the current
	// generation, so bytes are immutable per URL even though a seek rewrites
	// the same filenames. A stale URL from an older generation is never reissued.
	const contentType = segment === "init.mp4" ? "video/mp4" : "video/iso.segment";
	const baseHeaders: Record<string, string> = {
		"Content-Type": contentType,
		"Cache-Control": "private, max-age=3600, immutable",
		"Accept-Ranges": "bytes",
	};

	// Aborted clients must release the server-side segment wait (and never
	// trigger a fast seek) instead of holding it for the full timeout.
	const blob = await segmentService.get(sessionId, segment, request.signal);
	const ranged = byteRangeResponse(blob, request.headers.get("range"), baseHeaders);
	if (ranged) return ranged;

	set.headers["Content-Type"] = contentType;
	set.headers["Cache-Control"] = "private, max-age=3600, immutable";
	set.headers["Accept-Ranges"] = "bytes";

	return blob;
}
