import { mergeVary, notModifiedResponse } from "@/api/utils/http-response.utils";
import { matchesIfNoneMatch } from "@/utils/http/http.utils";

/**
 * Shared helpers for serving binary files (images, subtitles, plugin UI
 * assets) with ETag-based conditional requests.
 */

function binaryFileEtag(file: Blob): string | undefined {
	const lastModified = "lastModified" in file && typeof file.lastModified === "number" ? file.lastModified : undefined;
	if (file.size === 0 || lastModified === undefined) return undefined;

	return `"${file.size}-${Math.floor(lastModified)}"`;
}

/** The same size/mtime validator, from a stat the caller already took instead of statting the Blob again. */
function binaryFileEtagFromStats(stats: { size: number; mtimeMs: number }): string | undefined {
	if (stats.size === 0) return undefined;

	return `"${stats.size}-${Math.floor(stats.mtimeMs)}"`;
}

interface BinaryHeadersInit {
	contentType: string;
	etag: string | undefined;
	cacheControl: string;
	extraHeaders?: HeadersInit | Record<string, unknown> | undefined;
}

function binaryHeaders({ contentType, etag, cacheControl, extraHeaders }: BinaryHeadersInit): Headers {
	// A Headers instance or tuple list is copied natively; a plain record
	// (Elysia's `set.headers`) is set field by field in the same pass, keeping
	// only its string values — the filter `headersFromRecord` applied before
	// the copy this replaces.
	let headers: Headers;
	if (extraHeaders instanceof Headers || Array.isArray(extraHeaders)) {
		headers = new Headers(extraHeaders);
	} else {
		headers = new Headers();
		if (extraHeaders) {
			for (const key of Object.keys(extraHeaders)) {
				const value = extraHeaders[key];
				if (typeof value === "string") headers.set(key, value);
			}
		}
	}
	headers.set("Content-Type", contentType);
	headers.set("Cache-Control", cacheControl);
	// Preserve a Vary the caller already carried (CORS writes `Origin`); the
	// built Response's headers replace the ones Elysia collected.
	headers.set("Vary", mergeVary(headers.get("Vary"), "Accept-Encoding"));
	if (etag) headers.set("ETag", etag);

	return headers;
}

export interface BinaryResponseOptions {
	/**
	 * Extra headers merged into the response (e.g. CORS headers carried over
	 * from `set.headers`). The helper's own ETag/Cache-Control/Vary/Content-Type
	 * always win on conflict.
	 */
	headers?: HeadersInit | Record<string, unknown> | undefined;
	/** Strong validator supplied by a content-addressed cache, in quotes. */
	etag?: string | undefined;
	/**
	 * Stat of the served file, when the caller already took one: the ETag is
	 * derived from it instead of statting the Blob a second time. An explicit
	 * `etag` still wins; `Last-Modified` is not implied.
	 */
	fileStats?: { size: number; mtimeMs: number } | undefined;
	/** Last-Modified of the served representation, for conditional GETs without an ETag. */
	lastModifiedMs?: number | undefined;
	ifModifiedSince?: string | null | undefined;
}

function notModifiedSince(ifModifiedSince: string | null | undefined, lastModifiedMs: number | undefined): boolean {
	if (!ifModifiedSince || lastModifiedMs === undefined) return false;

	const since = Date.parse(ifModifiedSince);

	return !Number.isNaN(since) && Math.floor(lastModifiedMs / 1000) * 1000 <= since;
}

/**
 * Full conditional-request handling for a binary file: computes the
 * mtime-based ETag, answers 304 when `ifNoneMatch` matches (comma-separated
 * lists and weak validators included), otherwise returns the 200 response.
 * A cached immutable variant supplies its own strong ETag and Last-Modified.
 */
export function binaryFileResponse(
	file: Blob,
	contentType: string,
	cacheControl: string,
	ifNoneMatch: string | null | undefined,
	options?: BinaryResponseOptions,
): Response {
	const etag = options?.etag ?? (options?.fileStats ? binaryFileEtagFromStats(options.fileStats) : binaryFileEtag(file));
	const headers = binaryHeaders({ contentType, etag, cacheControl, extraHeaders: options?.headers });
	if (options?.lastModifiedMs !== undefined) headers.set("Last-Modified", new Date(options.lastModifiedMs).toUTCString());
	if (etag && matchesIfNoneMatch(ifNoneMatch, etag)) return notModifiedResponse(headers);
	// RFC 9110 §13.1.3: when If-None-Match is present, a recipient must ignore If-Modified-Since.
	if (!ifNoneMatch && notModifiedSince(options?.ifModifiedSince, options?.lastModifiedMs)) return notModifiedResponse(headers);
	return new Response(file, { status: 200, headers });
}

export interface AttachmentResponseOptions {
	filename: string;
	contentType: string;
	/** Encode per RFC 5987 (`filename*=UTF-8''…`) instead of the quoted form, for non-ASCII names. */
	rfc5987?: boolean | undefined;
	headers?: HeadersInit | undefined;
}

const CONTROL_CHARACTERS = /\p{Cc}/gu;
const NON_LATIN1_CHARACTERS = /[\u0100-\u{10ffff}]/gu;

/** A filename for the quoted `Content-Disposition` form: a quote or backslash is escaped and control characters are dropped. */
function quotedFilename(filename: string): string {
	return filename
		.replaceAll(CONTROL_CHARACTERS, "")
		.replaceAll("\\", String.raw`\\`)
		.replaceAll('"', String.raw`\"`);
}

/**
 * The disposition for the quoted form. Header values are ByteStrings, so a name
 * with characters above U+00FF cannot be carried there: it gets an ASCII
 * fallback plus the RFC 5987 form, which every modern client prefers.
 */
function attachmentDisposition(filename: string): string {
	const quoted = quotedFilename(filename);
	const ascii = quoted.replaceAll(NON_LATIN1_CHARACTERS, "_");
	if (ascii === quoted) return `attachment; filename="${quoted}"`;

	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename.replaceAll(CONTROL_CHARACTERS, ""))}`;
}

/** Response carrying a downloadable payload with a `Content-Disposition: attachment` header. */
export function attachmentResponse(body: BodyInit | null, options: AttachmentResponseOptions): Response {
	const disposition = options.rfc5987
		? `attachment; filename*=UTF-8''${encodeURIComponent(options.filename)}`
		: attachmentDisposition(options.filename);
	const headers = new Headers(options.headers);
	headers.set("Content-Type", options.contentType);
	headers.set("Content-Disposition", disposition);

	return new Response(body, { status: 200, headers });
}
