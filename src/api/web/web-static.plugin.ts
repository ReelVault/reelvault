import { type Dirent, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { file as bunFile } from "bun";
import { Elysia } from "elysia";
import { NotFoundError } from "elysia/error";

import { ROBOTS_TXT_PATH } from "@/api/api.constants";
import { resolveWebUiPolicy, ROBOTS_TAG_HEADER, ROBOTS_TAG_VALUE } from "@/api/middleware/security/security-headers.utils";
import { mergeVary } from "@/api/utils/http-response.utils";
import { isWebApiPath } from "@/api/utils/route-classification.utils";
import { serverConfig } from "@/config/server/server.config";
import { resolveWebDistRoot } from "@/config/server/web-dist.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { fileCacheKey, getFileStats } from "@/utils/filesystem/file.utils";
import { getExtension, isSubpath, resolveConfinedRealPath } from "@/utils/filesystem/path.utils";
import { isSecureRequest } from "@/utils/http/cookie-scheme.utils";
import { byteRangeResponse } from "@/utils/http/http-range.utils";
import { getPathname, getRequestPathname, matchesIfNoneMatch } from "@/utils/http/http.utils";
import { contentTypeForPath, MIME_TYPES } from "@/utils/http/mime.utils";

import { acceptsStaticEncoding, STATIC_ENCODING_PREFERENCE, type StaticEncoding } from "./web-static-encoding.utils";

const HTML_ENTRY = "index.html";
const HTML_CONTENT_TYPE = "text/html; charset=utf-8";
const ASSETS_PREFIX = "assets/";
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const HTML_CACHE_CONTROL = "no-cache";
const STATIC_CACHE_CONTROL = "public, max-age=3600";
const HEAD_TAG = "<head>";
const DOT_SEGMENT_REGEX = /^\.+[. ]*$/;

/**
 * Injected into the served index.html so the web client can detect
 * single-port hosting synchronously and target the API on this same origin —
 * the api.*-subdomain / port-3030 heuristics would miss reverse-proxy setups.
 */
const API_ORIGIN_META_TAG = '<meta name="reelvault-api-origin" content="same-origin">';

/** The transformed entry and its precomputed gzip, rebuilt together when index.html changes. */
interface IndexEntry {
	key: string;
	body: Buffer;
	gzipped: Buffer;
}

let indexEntryCache: IndexEntry | undefined;

/** Stat fields the handler needs; plain data for the ETag and entry cache key. */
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
 * A deploy swaps the whole web dist in place: an old content-hashed asset can
 * disappear while the process keeps running. A cached "exists" would answer
 * 200 with the old Content-Length and then abort the body on ENOENT, so every
 * request stats the path. Only a miss is cached: it is bounded and short-lived,
 * and it stops a repeated 404 from turning into an unbounded stat per request.
 */
const MISSING_PATH_CACHE_MAX_ENTRIES = 512;
const MISSING_PATH_TTL_MS = 60_000;
const missingPathCache = new MemoryCache<true>({
	ttlMs: MISSING_PATH_TTL_MS,
	maxSize: MISSING_PATH_CACHE_MAX_ENTRIES,
	name: "web.missing-path",
});

/** Stats a servable file, remembering a miss for one TTL window; null means "not a file on disk". */
async function statServableFile(path: string): Promise<FileStatView | null> {
	if (missingPathCache.has(path)) return null;

	const fileStat = await statOrNull(path);
	if (!fileStat?.isFile) {
		missingPathCache.set(path, true);

		return null;
	}

	return fileStat;
}

async function statIndexEntry(root: string): Promise<FileStatView | null> {
	return await statServableFile(join(root, HTML_ENTRY));
}

/** Stat for the requested path, plus whether it is the app entry. Null when missing. */
async function resolveEntryStat(
	root: string,
	relativePath: string,
	filePath: string,
): Promise<{ isHtmlEntry: boolean; fileStat: FileStatView | null }> {
	if (relativePath.length === 0 || relativePath === HTML_ENTRY) {
		return { isHtmlEntry: true, fileStat: await statIndexEntry(root) };
	}

	return { isHtmlEntry: false, fileStat: await statServableFile(filePath) };
}

async function loadIndexEntry(filePath: string, fileStat: FileStatView): Promise<IndexEntry> {
	const key = fileCacheKey(filePath, fileStat);
	let cached = indexEntryCache;
	if (cached?.key !== key) {
		const raw = await bunFile(filePath).text();
		const headIndex = raw.indexOf(HEAD_TAG);
		let body = raw;
		if (headIndex !== -1) {
			body = `${raw.slice(0, headIndex + HEAD_TAG.length)}${API_ORIGIN_META_TAG}${raw.slice(headIndex + HEAD_TAG.length)}`;
		}
		const identity = Buffer.from(body);
		// Bun's default level (6), not serverConfig.compression.gzipLevel (1): this runs once per
		// index mtime on a no-cache entry, so the ~20% smaller body repays the ~8 extra µs. It is
		// independent of compression.enabled too - these bytes leave with their own content-encoding
		// and never pass through the middleware.
		// blocks: ok — one-time gzip of the small SPA entry, recomputed only when index.html changes
		cached = { key, body: identity, gzipped: Buffer.from(Bun.gzipSync(identity)) };
		indexEntryCache = cached;
	}

	return cached;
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

/**
 * Win32 strips trailing dots/spaces from each path component, so ".. ",
 * ".. ." and "..." all reach the parent/current directory there. A segment
 * of only dots and trailing spaces collapses to "." or ".." under that
 * normalization and is refused like an exact "..".
 */
function isDotSegment(decoded: string): boolean {
	return DOT_SEGMENT_REGEX.test(decoded);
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

		if (decoded.startsWith(".")) return notFoundResponse();

		if (isDotSegment(decoded) || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
			return notFoundResponse();
		}

		segments.push(decoded);
	}

	return segments;
}

/** Only regular files with a known static MIME extension and no hidden segment are servable. */
function isServableWebPath(relativePath: string): boolean {
	if (relativePath.length === 0) return false;

	const segments = relativePath.split("/");
	if (segments.some((segment) => segment.length === 0 || segment.startsWith("."))) return false;

	return Object.hasOwn(MIME_TYPES, getExtension(relativePath));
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
	let direct: { isHtmlEntry: boolean; fileStat: FileStatView | null } = { isHtmlEntry: false, fileStat: null };
	if (relativePath.length === 0 || hasFileExtension) direct = await resolveEntryStat(root, relativePath, filePath);
	let isHtmlEntry = direct.isHtmlEntry;
	let entryStat = direct.fileStat;

	if (!entryStat?.isFile) {
		if (hasFileExtension) return notFoundResponse();
		if (relativePath.includes(".") && (await statServableFile(filePath))) return notFoundResponse();

		// SPA fallback: extension-less routes resolve to the app entry.
		isHtmlEntry = true;
		entryStat = await statIndexEntry(root);
		if (!entryStat?.isFile) return notFoundResponse();
	}

	// The lexical checks above cannot see through a symlink planted in the
	// dist, so the file actually served (the requested file, or the SPA entry
	// for the fallback) must stay confined to the root after following links.
	// A `missing` here raced the stat above and gets the same 404. The
	// confined real path is what gets served, so the checked path is the
	// opened path.
	const servedPath = isHtmlEntry ? join(root, HTML_ENTRY) : filePath;
	const confined = await resolveConfinedRealPath(servedPath, [root]);
	if (confined.status !== "confined") return notFoundResponse();

	return { filePath: confined.path, relativePath, isHtmlEntry, entryStat };
}

/** One accepted sidecar's stat outcome, in preference order. */
interface SidecarStat {
	candidate: StaticEncoding;
	path: string;
	stat: FileStatView | null;
}

/**
 * A range addresses identity bytes (a client cannot map an offset onto a
 * compressed representation), and the HTML entry is transformed in memory —
 * neither negotiates a sidecar. Otherwise start the stat of every accepted
 * sidecar at once, then await them in preference order (br, then gzip) and
 * keep the first the build actually wrote; awaiting in order (rather than
 * all at once) lets a br hit answer without waiting on the gzip stat, which
 * still settles in the background. A rejected stat rethrows at its own
 * position, so it masks exactly the candidates the sequential walk would
 * have masked: a failure below a hit never surfaces, and a failure above a
 * hit still does.
 */
async function selectRepresentation(entry: ServableEntry, request: Request, root: string): Promise<ServedRepresentation> {
	const rangeHeader = request.headers.get("range");
	const acceptEncoding = request.headers.get("accept-encoding");
	const identity: ServedRepresentation = { path: entry.filePath, stat: entry.entryStat, encoding: null, rangeHeader };

	if (entry.isHtmlEntry || rangeHeader) return identity;

	const accepted = STATIC_ENCODING_PREFERENCE.filter((candidate) => acceptsStaticEncoding(acceptEncoding, candidate));
	if (accepted.length === 0) return identity;

	// Start every accepted stat before awaiting any of them (see above); each
	// settles into a result instead of rejecting, so a loser that finishes
	// after an early hit can never surface as an unhandled rejection.
	const started = accepted.map(async (candidate): Promise<PromiseSettledResult<SidecarStat>> => {
		// Vite names the gzip sidecar `.gz`, not `.gzip`.
		const sidecarPath = `${entry.filePath}.${candidate === "br" ? "br" : "gz"}`;
		try {
			return { status: "fulfilled", value: { candidate, path: sidecarPath, stat: await statServableFile(sidecarPath) } };
		} catch (error) {
			return { status: "rejected", reason: error };
		}
	});

	for (const pending of started) {
		const settled = await pending;
		if (settled.status === "rejected") throw settled.reason;

		const { candidate, path: sidecarPath, stat: sidecarStat } = settled.value;
		if (!sidecarStat) continue;

		// The sidecar is resolved per request like the identity file: a link
		// planted in the dist must not serve bytes from outside the root, so
		// an unconfined sidecar is skipped and the identity bytes serve.
		const confined = await resolveConfinedRealPath(sidecarPath, [root]);
		if (confined.status !== "confined") continue;

		return { path: confined.path, stat: sidecarStat, encoding: candidate, rangeHeader };
	}

	return identity;
}

/** Compressed bytes are a different representation: they get their own validator. */
function etagForStat(stat: FileStatView, encoding: StaticEncoding | null): string {
	if (encoding) return `W/"${Math.floor(stat.mtimeMs)}-${stat.size}-${encoding}"`;

	return `W/"${Math.floor(stat.mtimeMs)}-${stat.size}"`;
}

function etagFor(served: ServedRepresentation, identity: FileStatView): string {
	if (served.encoding) return etagForStat(served.stat, served.encoding);

	return etagForStat(identity, null);
}

/** One servable representation of a boot-enumerated asset, with its validator and size frozen at listen time. */
interface StaticAssetVariant {
	path: string;
	encoding: StaticEncoding | null;
	etag: string;
	size: number;
}

/** A precompressed sidecar variant: the encoding is known, unlike the identity variant's null. */
interface EncodedStaticAssetVariant extends StaticAssetVariant {
	encoding: StaticEncoding;
}

/** A boot-enumerated file: identity bytes plus the sidecars the build wrote, in preference order. */
interface StaticAsset {
	identity: StaticAssetVariant;
	encoded: readonly EncodedStaticAssetVariant[];
	cacheControl: string;
	contentType: string;
}

/**
 * Serves one enumerated asset without touching the filesystem per request.
 * Returns undefined only when the configured web root changed since
 * enumeration, so the caller can fall back to the wildcard (which re-stats).
 */
export type WebStaticRouteHandler = (request: Request) => Response | undefined;

/** Bun `routes` entry for one asset: GET/HEAD only, every other method falls through to the fetch handler. */
export interface WebStaticRoute {
	GET: WebStaticRouteHandler;
	HEAD: WebStaticRouteHandler;
}

/**
 * The security headers the middleware stack would add, for responses that
 * bypass it via Bun routes, in the order they were written per request.
 * Built only when a header cache is (re)built, never per request.
 */
function securityHeaderEntries(policy: string, secure: boolean): Array<readonly [string, string]> {
	const entries: Array<readonly [string, string]> = [
		["X-Content-Type-Options", serverConfig.security.contentTypeOptions],
		["X-Frame-Options", serverConfig.security.frameOptions],
		["Referrer-Policy", serverConfig.security.referrerPolicy],
		["Permissions-Policy", serverConfig.security.permissionsPolicy],
		["Content-Security-Policy", policy],
		[ROBOTS_TAG_HEADER, ROBOTS_TAG_VALUE],
	];
	const hstsMaxAgeSeconds = serverConfig.security.hstsMaxAgeSeconds;
	if (secure && hstsMaxAgeSeconds > 0) entries.push(["Strict-Transport-Security", `max-age=${hstsMaxAgeSeconds}`]);

	return entries;
}

/**
 * Prebuilt responses for one variant under one CSP epoch, for both schemes.
 * A response is memoized once and cloned per request: cloning a file-backed
 * body is ~60-115 ns cheaper than constructing the Response again, and the
 * clone carries its own headers and body stream, so requests cannot bleed
 * into each other.
 */
interface VariantPrebuiltResponses {
	okSecure: Response;
	okInsecure: Response;
	notModifiedSecure: Response;
	notModifiedInsecure: Response;
}

/**
 * Every prebuilt response set for one asset, keyed by the resolved web-UI CSP
 * policy string it was built under. That string already keys on the plugin
 * CSP directives identity and the cast flag inside `resolveWebUiPolicy`, so
 * a plugin (un)register, a CSP refusal toggle or a cast toggle rebuilds the
 * cache on the next request instead of serving the stale policy.
 */
interface StaticAssetHeaderCache {
	policy: string;
	variants: Map<StaticAssetVariant, VariantPrebuiltResponses>;
	rangeSecure: Record<string, string>;
	rangeInsecure: Record<string, string>;
}

function buildOkHeaders(asset: StaticAsset, variant: StaticAssetVariant, policy: string, secure: boolean): Headers {
	const headers = new Headers();
	headers.set("Content-Type", asset.contentType);
	headers.set("Cache-Control", asset.cacheControl);
	headers.set("ETag", variant.etag);
	headers.set("Accept-Ranges", "bytes");
	// Static routes answer below the CORS layer, so no ACAO header can vary by
	// Origin here: only the negotiated encoding does.
	headers.set("Vary", "Accept-Encoding");
	for (const [name, value] of securityHeaderEntries(policy, secure)) headers.set(name, value);
	if (variant.encoding) headers.set("Content-Encoding", variant.encoding);
	headers.set("Content-Length", String(variant.size));

	return headers;
}

/** A 304 must repeat the validating headers of the representation it was issued for. */
function buildNotModifiedHeaders(asset: StaticAsset, variant: StaticAssetVariant, policy: string, secure: boolean): Headers {
	const headers = new Headers();
	headers.set("Cache-Control", asset.cacheControl);
	headers.set("ETag", variant.etag);
	headers.set("Vary", "Accept-Encoding");
	for (const [name, value] of securityHeaderEntries(policy, secure)) headers.set(name, value);
	if (variant.encoding) headers.set("Content-Encoding", variant.encoding);

	return headers;
}

/**
 * The plain record `byteRangeResponse` spreads for a 206/416: the 200 base
 * headers of the identity variant, before Content-Encoding/Content-Length.
 * Treated as immutable — the range helper copies it before adding
 * Content-Range, and a fallthrough to 200 serves the prebuilt ok headers.
 */
function buildRangeHeaders(asset: StaticAsset, policy: string, secure: boolean): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": asset.contentType,
		"Cache-Control": asset.cacheControl,
		ETag: asset.identity.etag,
		"Accept-Ranges": "bytes",
		// Prebuilt for the Bun static routes, where no CORS layer runs: the
		// representation varies by encoding only.
		Vary: "Accept-Encoding",
	};
	for (const [name, value] of securityHeaderEntries(policy, secure)) headers[name] = value;

	return headers;
}

function buildVariantPrebuiltResponses(asset: StaticAsset, variant: StaticAssetVariant, policy: string): VariantPrebuiltResponses {
	// One BunFile for both schemes: constructing a Response around it is what
	// the per-request path did; the memoized responses only clone afterwards.
	const file = bunFile(variant.path);

	return {
		okSecure: new Response(file, { status: 200, headers: buildOkHeaders(asset, variant, policy, true) }),
		okInsecure: new Response(file, { status: 200, headers: buildOkHeaders(asset, variant, policy, false) }),
		notModifiedSecure: new Response(null, { status: 304, headers: buildNotModifiedHeaders(asset, variant, policy, true) }),
		notModifiedInsecure: new Response(null, { status: 304, headers: buildNotModifiedHeaders(asset, variant, policy, false) }),
	};
}

function buildStaticAssetHeaderCache(asset: StaticAsset, policy: string): StaticAssetHeaderCache {
	const variants = new Map<StaticAssetVariant, VariantPrebuiltResponses>();
	variants.set(asset.identity, buildVariantPrebuiltResponses(asset, asset.identity, policy));
	for (const variant of asset.encoded) variants.set(variant, buildVariantPrebuiltResponses(asset, variant, policy));

	return {
		policy,
		variants,
		rangeSecure: buildRangeHeaders(asset, policy, true),
		rangeInsecure: buildRangeHeaders(asset, policy, false),
	};
}

/** The representation to serve: a range addresses identity bytes, so sidecars are only negotiated without one. */
function selectEnumeratedVariant(asset: StaticAsset, request: Request): StaticAssetVariant {
	if (request.headers.get("range")) return asset.identity;

	const acceptEncoding = request.headers.get("accept-encoding");
	for (const candidate of asset.encoded) {
		if (acceptsStaticEncoding(acceptEncoding, candidate.encoding)) return candidate;
	}

	return asset.identity;
}

/** A resolved cache (rebuilt when the CSP policy moved) and the variant's prebuilt responses. */
interface ResolvedPrebuiltResponses {
	cache: StaticAssetHeaderCache;
	prebuilt: VariantPrebuiltResponses;
}

function resolvePrebuiltResponses(
	cache: StaticAssetHeaderCache,
	asset: StaticAsset,
	variant: StaticAssetVariant,
	policy: string,
): ResolvedPrebuiltResponses {
	let current = cache;
	if (policy !== current.policy) current = buildStaticAssetHeaderCache(asset, policy);

	let prebuilt = current.variants.get(variant);
	if (!prebuilt) {
		prebuilt = buildVariantPrebuiltResponses(asset, variant, policy);
		current.variants.set(variant, prebuilt);
	}

	return { cache: current, prebuilt };
}

function createStaticAssetHandler(root: string, asset: StaticAsset): WebStaticRouteHandler {
	// Prebuilt per variant (content-encoding x secure) at handler creation;
	// `resolveWebUiPolicy` is the memoized CSP lookup, so comparing its
	// string per request is the invalidation check for plugin/cast changes.
	// Each request clones a prebuilt Response: the clone owns its headers and
	// body stream, so requests cannot leak into each other.
	let headerCache = buildStaticAssetHeaderCache(asset, resolveWebUiPolicy());

	return (request) => {
		if (resolveWebDistRoot() !== root) return;

		const rangeHeader = request.headers.get("range");
		const variant = selectEnumeratedVariant(asset, request);
		const policy = resolveWebUiPolicy();
		const resolved = resolvePrebuiltResponses(headerCache, asset, variant, policy);
		headerCache = resolved.cache;
		const prebuilt = resolved.prebuilt;
		const secure = isSecureRequest(request);

		if (matchesIfNoneMatch(request.headers.get("if-none-match"), variant.etag)) {
			return (secure ? prebuilt.notModifiedSecure : prebuilt.notModifiedInsecure).clone();
		}

		if (rangeHeader) {
			const ranged = byteRangeResponse(
				bunFile(asset.identity.path),
				rangeHeader,
				secure ? headerCache.rangeSecure : headerCache.rangeInsecure,
				request.headers.get("if-range"),
			);
			if (ranged) return ranged;
		}

		return (secure ? prebuilt.okSecure : prebuilt.okInsecure).clone();
	};
}

/**
 * Stats a regular file synchronously at boot; null when it is missing, not a
 * file, or a symlink. `lstat` never follows links, so a sidecar planted as a
 * link is refused here instead of being frozen into an enumerated variant.
 */
function statFileAtBoot(path: string): FileStatView | null {
	try {
		// blocks: ok — boot-time web dist enumeration in the listen path only
		const stat = lstatSync(path);
		if (!stat.isFile()) return null;

		return { mtimeMs: stat.mtimeMs, size: stat.size, isFile: true };
	} catch {
		return null;
	}
}

/** The real web root for boot confinement checks; a missing root enumerates no files, so the lexical fallback decides nothing. */
function realRootAtBoot(root: string): string {
	try {
		// blocks: ok — boot-time web dist enumeration in the listen path only
		return realpathSync(root);
	} catch {
		return root;
	}
}

/** One boot-accepted sidecar: a regular file whose real path stays under the root. */
function probeSidecarAtBoot(realRoot: string, sidecarPath: string): { path: string; stat: FileStatView } | null {
	const stat = statFileAtBoot(sidecarPath);
	if (!stat) return null;

	let realSidecarPath: string;
	try {
		// blocks: ok — boot-time web dist enumeration in the listen path only
		realSidecarPath = realpathSync(sidecarPath);
	} catch {
		return null;
	}
	if (!isSubpath(realSidecarPath, realRoot)) return null;

	return { path: realSidecarPath, stat };
}

/** Every regular file under the web root, relative with `/` separators. */
function collectWebDistFiles(root: string): string[] {
	const files: string[] = [];
	const pending: string[] = [""];
	while (pending.length > 0) {
		const relativeDir = pending.pop() ?? "";
		let entries: Dirent[];
		try {
			// blocks: ok — boot-time web dist enumeration in the listen path only
			entries = readdirSync(join(root, relativeDir), { withFileTypes: true });
		} catch {
			continue;
		}

		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) pending.push(relativePath);
			else if (entry.isFile()) files.push(relativePath);
		}
	}

	return files;
}

/**
 * A dist file is enumerable when it is servable, not a sidecar, not API-owned
 * and not the robots directive. `/robots.txt` is excluded because the robots
 * route owns it: a bundled file shadowing it in Bun's static routes would
 * silently replace the crawl directive.
 */
function isEnumerableWebFile(relativePath: string): boolean {
	if (relativePath === HTML_ENTRY) return false;
	if (!isServableWebPath(relativePath)) return false;
	if (relativePath.endsWith(".br") || relativePath.endsWith(".gz")) return false;
	if (isWebApiPath(`/${relativePath}`)) return false;

	return `/${relativePath}` !== ROBOTS_TXT_PATH;
}

/**
 * Enumerates the web dist into Bun static routes at boot: per file, the ETag,
 * size, content type and cache policy are frozen so requests skip both the
 * Elysia middleware stack and the wildcard's per-request stats. The SPA entry
 * (`index.html`), sidecar files themselves and API-owned paths stay with the
 * wildcard, and the robots directive with its own route. Enumeration is
 * boot-frozen by design: an in-place dist swap is served by the new routes
 * only after a restart (the updater restarts), and the wildcard remains the
 * safety net for everything not enumerated.
 */
export function buildWebStaticRoutes(root: string): Record<string, WebStaticRoute> {
	const routes: Record<string, WebStaticRoute> = {};
	const realRoot = realRootAtBoot(root);

	for (const relativePath of collectWebDistFiles(root)) {
		if (!isEnumerableWebFile(relativePath)) continue;

		const filePath = join(root, relativePath);
		const identityStat = statFileAtBoot(filePath);
		if (!identityStat) continue;

		const encoded: EncodedStaticAssetVariant[] = [];
		for (const encoding of STATIC_ENCODING_PREFERENCE) {
			// Vite names the gzip sidecar `.gz`, not `.gzip`.
			const sidecarPath = `${filePath}.${encoding === "br" ? "br" : "gz"}`;
			// A sidecar escaping the root (including a planted link) is dropped,
			// never frozen into a variant the handler would serve unconfined.
			const sidecar = probeSidecarAtBoot(realRoot, sidecarPath);
			if (!sidecar) continue;

			encoded.push({ path: sidecar.path, encoding, etag: etagForStat(sidecar.stat, encoding), size: sidecar.stat.size });
		}

		const asset: StaticAsset = {
			identity: { path: filePath, encoding: null, etag: etagForStat(identityStat, null), size: identityStat.size },
			encoded,
			cacheControl: cacheControlFor(false, relativePath),
			contentType: contentTypeForPath(filePath),
		};
		const handler = createStaticAssetHandler(root, asset);
		const routePath = `/${relativePath
			.split("/")
			.map((segment) => encodeURIComponent(segment))
			.join("/")}`;
		routes[routePath] = { GET: handler, HEAD: handler };
	}

	return routes;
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

	const served = await selectRepresentation(entry, request, root);
	const etag = etagFor(served, entry.entryStat);
	const cacheControl = cacheControlFor(entry.isHtmlEntry, entry.relativePath);
	// The entry negotiates gzip against identity, so it varies on Accept-Encoding too.
	// Merge into the lowercase key the CORS layer seeds (`vary: Origin`): assigning a
	// capital `Vary` beside it would put both keys on the wire and repeat Origin.
	const vary = mergeVary(set.headers.vary, "Accept-Encoding");

	if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
		set.status = 304;
		// A 304 must repeat the validating headers (and keep the HTML entry's type).
		set.headers["Cache-Control"] = cacheControl;
		set.headers.ETag = etag;
		set.headers.vary = vary;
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
		set.headers.vary = vary;

		const indexEntry = await loadIndexEntry(entry.filePath, entry.entryStat);
		if (acceptsStaticEncoding(request.headers.get("accept-encoding"), "gzip")) {
			// Lowercase on purpose: the compression middleware bails on a lowercase
			// `content-encoding`, so it never gzips these already-gzipped bytes again.
			set.headers["content-encoding"] = "gzip";

			return indexEntry.gzipped;
		}

		return indexEntry.body;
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
	const ranged = byteRangeResponse(handle, served.rangeHeader, headers, request.headers.get("if-range"));
	if (ranged) return ranged;

	// A 206 was built from identity bytes above; only the full representation
	// carries the encoding and its own content length.
	if (served.encoding) headers["Content-Encoding"] = served.encoding;
	headers["Content-Length"] = String(served.stat.size);

	return new Response(handle, { status: 200, headers });
});
