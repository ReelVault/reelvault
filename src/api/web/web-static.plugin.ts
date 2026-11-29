import { join } from "node:path";
import { file as bunFile } from "bun";
import { Elysia } from "elysia";
import { NotFoundError } from "elysia/error";
import { isWebApiPath } from "@/api/utils/route-classification.utils";
import { resolveWebDistRoot } from "@/config/server/web-dist.utils";
import { fileCacheKey, getFileStats } from "@/utils/file.utils";
import { getPathname, getRequestPathname, matchesIfNoneMatch } from "@/utils/http.utils";
import { byteRangeResponse } from "@/utils/http-range.utils";
import { MemoryCache } from "@/utils/memory.cache";
import { contentTypeForPath, MIME_TYPES } from "@/utils/mime.utils";
import { getExtension } from "@/utils/path.utils";
import { acceptsStaticEncoding, STATIC_ENCODING_PREFERENCE, type StaticEncoding } from "./web-static-encoding.utils";

const HTML_ENTRY = "index.html";
const HTML_CONTENT_TYPE = "text/html; charset=utf-8";
const ASSETS_PREFIX = "assets/";
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const HTML_CACHE_CONTROL = "no-cache";
const STATIC_CACHE_CONTROL = "public, max-age=3600";
const HEAD_TAG = "<head>";

/**
 * Injected into the served index.html so the web client can detect
 * single-port hosting synchronously and target the API on this same origin —
 * the api.*-subdomain / port-3030 heuristics would miss reverse-proxy setups.
 */
const API_ORIGIN_META_TAG = '<meta name="reelvault-api-origin" content="same-origin">';

let indexEntryCache: { key: string; body: Buffer } | undefined;

/** Stat fields the handler needs; plain data so `assets/` entries can be cached. */
interface FileStatView {
	mtimeMs: number;
	size: number;
	isFile: boolean;
}

/** Stats the file at `path`; null when it is missing or unreadable. */
async function statOrNull(path: string): Promise<FileStatView | null> {
	const fileStat = await getFileStats(path);
	if (!fileStat) return null;

	return { mtimeMs: fileStat.mtimeMs, size: fileStat.size, isFile: fileStat.isFile() };
}

/**
 * Stats for immutable `assets/` files, keyed by path. Names are content-hashed
 * and served `immutable`, so a cached entry never goes stale in place; the cap
 * only bounds a long-lived process.
 */
const ASSET_STAT_CACHE_MAX_ENTRIES = 512;
const assetStatCache = new MemoryCache<FileStatView>({
	ttlMs: -1, // content-hashed names never change in place
	maxSize: ASSET_STAT_CACHE_MAX_ENTRIES,
	name: "web.asset-stat",
});

/**
 * Sidecar existence/size, keyed by sidecar path. A short TTL lets a deploy that
 * adds (or removes) a sidecar under an already-cached path heal on its own;
 * cached misses are kept so a request stats each candidate at most once.
 */
const SIDECAR_STAT_CACHE_MAX_ENTRIES = 512;
const SIDECAR_STAT_TTL_MS = 60_000;
const sidecarStatCache = new MemoryCache<{ stat: FileStatView | null }>({
	ttlMs: SIDECAR_STAT_TTL_MS,
	maxSize: SIDECAR_STAT_CACHE_MAX_ENTRIES,
	name: "web.sidecar-stat",
});

/** Stats a compressed sidecar once per path per TTL window; null means "no usable sidecar". */
async function statSidecar(sidecarPath: string): Promise<FileStatView | null> {
	const cached = sidecarStatCache.get(sidecarPath);
	if (cached) return cached.stat;

	const stat = await statOrNull(sidecarPath);
	const usable = stat?.isFile ? stat : null;
	sidecarStatCache.set(sidecarPath, { stat: usable });

	return usable;
}

async function statIndexEntry(root: string): Promise<FileStatView | null> {
	return await statOrNull(join(root, HTML_ENTRY));
}

/**
 * Stat for the requested path, plus whether it is the app entry. `/` and
 * `/index.html` resolve straight to index.html; `assets/` stats come from the
 * immutable-path cache; everything else stats the file. Null when missing.
 */
async function resolveEntryStat(
	root: string,
	relativePath: string,
	filePath: string,
): Promise<{ isHtmlEntry: boolean; fileStat: FileStatView | null }> {
	if (relativePath.length === 0 || relativePath === HTML_ENTRY) {
		return { isHtmlEntry: true, fileStat: await statIndexEntry(root) };
	}

	if (relativePath.startsWith(ASSETS_PREFIX)) {
		const cached = assetStatCache.get(filePath);
		if (cached) return { isHtmlEntry: false, fileStat: cached };

		const fileStat = await statOrNull(filePath);
		if (fileStat?.isFile) assetStatCache.set(filePath, fileStat);

		return { isHtmlEntry: false, fileStat };
	}

	return { isHtmlEntry: false, fileStat: await statOrNull(filePath) };
}

async function loadIndexEntry(root: string, fileStat: FileStatView): Promise<Buffer> {
	const filePath = join(root, HTML_ENTRY);
	const key = fileCacheKey(root, fileStat);
	if (indexEntryCache?.key !== key) {
		const raw = await bunFile(filePath).text();
		const headIndex = raw.indexOf(HEAD_TAG);
		let body = raw;
		if (headIndex !== -1) {
			body = `${raw.slice(0, headIndex + HEAD_TAG.length)}${API_ORIGIN_META_TAG}${raw.slice(headIndex + HEAD_TAG.length)}`;
		}
		indexEntryCache = { key, body: Buffer.from(body) };
	}

	return indexEntryCache.body;
}

function notFoundResponse(): Response {
	return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

function cacheControlFor(isHtmlEntry: boolean, relativePath: string) {
	if (isHtmlEntry) return HTML_CACHE_CONTROL;
	if (relativePath.startsWith(ASSETS_PREFIX)) return IMMUTABLE_CACHE_CONTROL;

	return STATIC_CACHE_CONTROL;
}

interface ServableEntry {
	filePath: string;
	relativePath: string;
	isHtmlEntry: boolean;
	entryStat: FileStatView;
}

interface ServedRepresentation {
	path: string;
	stat: FileStatView;
	encoding: StaticEncoding | null;
	rangeHeader: string | null;
}

/** Decodes path segments, refusing traversal and malformed escapes. */
function parsePathSegments(request: Request): string[] | Response {
	const segments: string[] = [];
	for (const rawSegment of getRequestPathname(request.url).split("/")) {
		if (rawSegment.length === 0) continue;

		let decoded: string;
		try {
			decoded = decodeURIComponent(rawSegment);
		} catch {
			return notFoundResponse();
		}

		if (decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
			return notFoundResponse();
		}

		segments.push(decoded);
	}

	return segments;
}

/** Resolves the request to a real file, or to the transformed SPA entry. */
async function resolveServableEntry(root: string, segments: string[]): Promise<ServableEntry | Response> {
	const relativePath = segments.join("/");
	// Only KNOWN servable extensions mark a path as a file request. Plugin ids
	// contain dots ("org.example.app"), so testing for any ".suffix" would turn
	// their SPA routes into 404s before the fallback could serve index.html.
	const hasFileExtension = Object.hasOwn(MIME_TYPES, getExtension(relativePath));
	const filePath = join(root, ...segments);
	// A direct `/index.html` request (the PWA precache, curious users) must get the
	// same transformed entry as the SPA fallback — without the injected API-origin
	// marker the service worker would pin an app shell that targets the wrong API
	// origin, and without no-cache browsers keep a stale shell for an hour.
	const direct = await resolveEntryStat(root, relativePath, filePath);
	let isHtmlEntry = direct.isHtmlEntry;
	let entryStat = direct.fileStat;

	if (!entryStat?.isFile) {
		if (hasFileExtension) return notFoundResponse();

		// SPA fallback: extension-less routes resolve to the app entry.
		isHtmlEntry = true;
		entryStat = await statIndexEntry(root);
		if (!entryStat?.isFile) return notFoundResponse();
	}

	return { filePath, relativePath, isHtmlEntry, entryStat };
}

/**
 * A range addresses identity bytes (a client cannot map an offset onto a
 * compressed representation), and the HTML entry is transformed in memory —
 * neither negotiates a sidecar. Otherwise try br, then gzip, and keep the first
 * one the client accepts and the build actually wrote.
 */
async function selectRepresentation(entry: ServableEntry, request: Request): Promise<ServedRepresentation> {
	const rangeHeader = request.headers.get("range");
	const acceptEncoding = request.headers.get("accept-encoding");
	let path = entry.filePath;
	let stat = entry.entryStat;
	let encoding: StaticEncoding | null = null;

	if (!(entry.isHtmlEntry || rangeHeader)) {
		for (const candidate of STATIC_ENCODING_PREFERENCE) {
			if (!acceptsStaticEncoding(acceptEncoding, candidate)) continue;

			// Vite names the gzip sidecar `.gz`, not `.gzip`.
			const sidecarPath = `${entry.filePath}.${candidate === "br" ? "br" : "gz"}`;
			const sidecarStat = await statSidecar(sidecarPath);
			if (!sidecarStat) continue;

			path = sidecarPath;
			stat = sidecarStat;
			encoding = candidate;
			break;
		}
	}

	return { path, stat, encoding, rangeHeader };
}

/** Compressed bytes are a different representation: they get their own validator. */
function etagFor(served: ServedRepresentation, identity: FileStatView): string {
	if (served.encoding) return `W/"${Math.floor(served.stat.mtimeMs)}-${served.stat.size}-${served.encoding}"`;

	return `W/"${Math.floor(identity.mtimeMs)}-${identity.size}"`;
}

/**
 * Serves the bundled web UI (SPA) when a web dist is present — APP_WEB_DIST or
 * `./web`. Mounted after the API router: the wildcard only catches paths the
 * API surface did not, and API paths rethrow NOT_FOUND so unknown /v1 & /openapi
 * routes keep their JSON 404 envelope.
 */
export const webStaticPlugin = new Elysia({ name: "WebStatic" }).get("/*", async ({ request, set }) => {
	// An API path that reached the wildcard answered 404 inside the API router
	// (the router owns the /v1 routes); it must keep the JSON error envelope
	// instead of falling through to the SPA shell.
	if (isWebApiPath(getPathname(request.url))) {
		throw new NotFoundError();
	}

	const root = resolveWebDistRoot();
	if (!root) throw new NotFoundError();

	const segments = parsePathSegments(request);
	if (segments instanceof Response) return segments;

	const entry = await resolveServableEntry(root, segments);
	if (entry instanceof Response) return entry;

	const served = await selectRepresentation(entry, request);
	const etag = etagFor(served, entry.entryStat);
	const cacheControl = cacheControlFor(entry.isHtmlEntry, entry.relativePath);
	const vary = entry.isHtmlEntry ? undefined : "Accept-Encoding";

	if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
		set.status = 304;
		// A 304 must repeat the validating headers (and keep the HTML entry's type).
		set.headers["Cache-Control"] = cacheControl;
		set.headers.ETag = etag;
		if (vary) set.headers.Vary = vary;
		if (served.encoding) set.headers["Content-Encoding"] = served.encoding;
		if (entry.isHtmlEntry) set.headers["Content-Type"] = HTML_CONTENT_TYPE;

		return "";
	}

	// The HTML entry stays an in-memory buffer: it is meta-tag-transformed and
	// hot. Real files stream through Bun's minimal-copy file handle instead of
	// being read whole into the heap, with single-range support for resumable /
	// seeking clients. Returning a Response bypasses `set.headers`, so the full
	// header set travels on the Response itself.
	if (entry.isHtmlEntry) {
		set.headers["Content-Type"] = HTML_CONTENT_TYPE;
		set.headers["Cache-Control"] = cacheControl;
		set.headers.ETag = etag;

		return await loadIndexEntry(root, entry.entryStat);
	}

	const headers: Record<string, string> = {
		"Content-Type": contentTypeForPath(entry.filePath), // the sidecar's type is the original file's type
		"Cache-Control": cacheControl,
		ETag: etag,
		"Accept-Ranges": "bytes",
		// A Response replaces the CORS plugin's `Vary: Origin`, so declare both
		// dimensions here: the ACAO echo depends on Origin, the body on encoding.
		Vary: "Origin, Accept-Encoding",
	};

	const handle = bunFile(served.path);
	const ranged = byteRangeResponse(handle, served.rangeHeader, headers);
	if (ranged) return ranged;

	// A 206 was built from identity bytes above; only the full representation
	// carries the encoding and its own content length.
	if (served.encoding) headers["Content-Encoding"] = served.encoding;
	headers["Content-Length"] = String(served.stat.size);

	return new Response(handle, { status: 200, headers });
});
