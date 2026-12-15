import { getSearchParams } from "@/utils/http/http.utils";
import { logger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";
import { OuterBodyRequiredError } from "./api-1-6.errors";
import type { BodyTransform } from "./api-1-6-body.utils";
import type { LegacyResponseSet, LegacyRouteOptions } from "./api-1-6-route.types";

/**
 * Backward compatibility for clients that still speak the 1.6 API (the mobile and TV app, and a web page, until
 * their update is installed). Every route in this folder is a thin translation onto the 1.7 route that owns the
 * behavior: it rewrites the method, path, query and body, dispatches to the real router, and maps the answer back
 * to the 1.6 wire shape. No rule lives here, so authorization, rate limits and validation are the 1.7 route's own.
 *
 * The routes are hidden from OpenAPI and absent from the SDK. Delete this folder (and its mount in
 * `http-app.factory.ts`) once the 1.6 clients are gone.
 */

export type LegacyMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface Target {
	method: LegacyMethod;
	path: string;
	query?: Record<string, string> | undefined;
	/**
	 * The caller's query substring as sent (no leading `?`, cut at `#`), forwarded untouched instead of a
	 * parse-and-re-encode round trip. Wins over `query` when both are set. Duplicate keys reach the inner
	 * parser as sent, exactly as a direct 1.7 call with the same query string would.
	 */
	rawQuery?: string | undefined;
	body?: unknown;
	/**
	 * The raw JSON text to send as the body, forwarded as written instead of stringifying `body`. Wins over
	 * `body` when both are set, exactly as `rawQuery` wins over `query`.
	 */
	bodyText?: string | undefined;
	/** Forward the caller's bytes and content type untouched (an upload), instead of re-encoding `body` as JSON. */
	raw?: boolean | undefined;
}

export interface RequestParts {
	params: Record<string, string>;
	query: URLSearchParams;
	/** The caller's query substring as sent: after the first `?`, cut at `#`; empty when there is none. */
	rawQuery: string;
	body: unknown;
	/**
	 * The caller's body bytes decoded as text, never parsed. Absent on hand-built parts, where a transform
	 * that reads it falls back to the parsed `body`.
	 */
	bodyText?: string | undefined;
	/** The caller's `Cookie` header; some 1.6 routes meant two things and only the cookies tell which. */
	cookie: string;
}

/** A 1.6 route that needs more than one 1.7 call (or a decision between calls) to answer. */
export interface Composed {
	method: LegacyMethod;
	/** The 1.6 path, relative to `/v1`. */
	from: string;
	/** Extra Elysia registration options; absent for the plain table defaults. */
	route?: LegacyRouteOptions | undefined;
	/**
	 * The run reads the caller's body from the request itself (`request.formData()`) and never `parts.body`,
	 * so the routes skip their outer body read for it: in Bun a second body read throws, so reading first
	 * would break the run (and copy the upload for nothing).
	 */
	readsBodyFromRequest?: boolean | undefined;
	run: (request: Request, parts: RequestParts, dispatch: Dispatch, set: LegacyResponseSet) => Promise<Response>;
}

export interface Rewrite {
	method: LegacyMethod;
	/** The 1.6 path, relative to `/v1`. */
	from: string;
	to: (parts: RequestParts) => Target;
	/** Maps the 1.7 answer back to the 1.6 shape; without it the answer passes through unchanged. */
	reply?: (response: Response, parts: RequestParts) => Response | Promise<Response>;
}

/** Sent on every legacy answer so a client (or an operator reading logs) can tell the route is on its way out. */
export const DEPRECATION_HEADER = "deprecation";

/** Better Auth keeps the sign-in two-factor challenge in a cookie whose name contains this. */
export const TWO_FACTOR_CHALLENGE_COOKIE = "two_factor";

export function jsonResponse(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

/** A 1.6 mutation answered `{ success: true }`; 1.7 answers 204. Errors keep their 1.7 envelope. */
export function successReply(response: Response): Response {
	if (!response.ok) return response;

	return jsonResponse({ success: true });
}

/** 1.6 answered `{ deleted: n }` for a single notification. */
export function deletedOneReply(response: Response): Response {
	if (!response.ok) return response;

	return jsonResponse({ deleted: 1 });
}

export async function unreadCountReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const page: unknown = await response.json();
	const total = isRecord(page) && typeof page.total === "number" ? page.total : 0;

	return jsonResponse({ count: total });
}

export async function jsonOf(response: Response): Promise<Record<string, unknown>> {
	const value: unknown = await response.json();

	return isRecord(value) ? value : {};
}

/** 1.6 answered a profile's PIN state as `{ hasPin }`; 1.7 puts the flag on the profile. */
export async function pinStatusReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const profile = await jsonOf(response);

	return jsonResponse({ hasPin: profile.hasPin === true });
}

/** 1.6 answered a title's watched flag as `{ watched }`; 1.7 puts the status in the row's `state`. */
export async function watchedReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const page = await jsonOf(response);
	const rows = Array.isArray(page.data) ? page.data : [];
	const first: unknown = rows[0];
	const state = isRecord(first) ? first.state : undefined;

	return jsonResponse({ watched: isRecord(state) && state.status === "watched" });
}

/** 1.6 answered a Next Up flag as `{ metadataId, <flag> }`; 1.7 answers the series preferences. */
export function nextUpReply(flag: "rejected" | "rewatch"): (response: Response, parts: RequestParts) => Promise<Response> {
	return async (response, parts) => {
		if (!response.ok) return response;
		const preferences = await jsonOf(response);
		const nextUp = isRecord(preferences.nextUp) ? preferences.nextUp : {};

		return jsonResponse({ metadataId: param(parts, "metadataId"), [flag]: nextUp[flag] === true });
	};
}

/** 1.6 answered how many playback sessions were closed; 1.7 answers one result per session. */
export async function closedSessionsReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const body = await jsonOf(response);
	const results = Array.isArray(body.results) ? body.results : [];

	return jsonResponse({ closed: results.filter((result) => isRecord(result) && result.ok === true).length });
}

/** 1.6 answered a status as `{ remaining }`; 1.7 answers `{ enabled, backupCodesRemaining }`. */
export async function backupCodesStatusReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const status = await jsonOf(response);

	return jsonResponse({ remaining: status.backupCodesRemaining ?? null });
}

/** A JSON-text answer with the same headers `Response.json` sets, without re-serializing the value. */
export function jsonTextResponse(text: string): Response {
	return new Response(text, { headers: { "content-type": "application/json;charset=utf-8" } });
}

/** Whether the `\uXXXX` escape at `slash` is the form the serializer emits (a control without a short escape, lowercase hex). */
function isCanonicalUnicodeEscape(text: string, slash: number): boolean {
	let value = 0;
	for (let j = 0; j < 4; j++) {
		const code = text.charCodeAt(slash + 2 + j);
		if (code >= 0x30 && code <= 0x39) {
			value = value * 16 + (code - 0x30);
			continue;
		}
		if (code >= 0x61 && code <= 0x66) {
			value = value * 16 + (code - 0x61 + 10);
			continue;
		}

		return false;
	}

	return value < 0x20 && value !== 0x08 && value !== 0x09 && value !== 0x0a && value !== 0x0c && value !== 0x0d;
}

/** The index just after the string starting at `start`, or -1 when it never ends or carries an escape re-serialization would rewrite. */
function jsonStringEnd(text: string, start: number): number {
	let i = start + 1;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code === 0x5c) {
			if (text.charCodeAt(i + 1) === 0x75 && !isCanonicalUnicodeEscape(text, i)) return -1;
			i += 2;
			continue;
		}
		if (code === 0x22) return i + 1;
		i++;
	}

	return -1;
}

/** The index just after the bracketed value starting at `start`, or -1 on structural whitespace or an unterminated value. */
function jsonBracketValueEnd(text: string, start: number): number {
	let depth = 0;
	let i = start;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code === 0x22) {
			const end = jsonStringEnd(text, i);
			if (end === -1) return -1;
			i = end;
			continue;
		}
		if (code === 0x5b || code === 0x7b) {
			depth++;
			i++;
			continue;
		}
		if (code === 0x5d || code === 0x7d) {
			depth--;
			i++;
			if (depth === 0) return i;
			continue;
		}
		if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) return -1;
		i++;
	}

	return -1;
}

/** The index just after a primitive value starting at `start`, or -1 on structural whitespace or the end of the text. */
function jsonPrimitiveValueEnd(text: string, start: number): number {
	let i = start;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code === 0x2c || code === 0x7d) return i;
		if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) return -1;
		i++;
	}

	return -1;
}

/** The index just after the JSON value starting at `start`, or -1 when the scan cannot delimit it. */
function jsonValueEnd(text: string, start: number): number {
	const code = text.charCodeAt(start);
	if (code === 0x22) return jsonStringEnd(text, start);
	if (code === 0x5b || code === 0x7b) return jsonBracketValueEnd(text, start);

	return jsonPrimitiveValueEnd(text, start);
}

/** Whether the raw string token `text[start..end)` is exactly `"<key>"` with no escapes. */
function isRawJsonKey(text: string, start: number, end: number, key: string): boolean {
	if (end - start !== key.length + 2) return false;
	for (let j = 0; j < key.length; j++) {
		if (text.charCodeAt(start + 1 + j) !== key.charCodeAt(j)) return false;
	}

	return true;
}

interface Depth1Member {
	isKey: boolean;
	valueStart: number;
	valueEnd: number;
}

/** One `"key":value` member starting at `start`, or `undefined` when the text is not shaped like one. */
function depth1Member(text: string, key: string, start: number): Depth1Member | undefined {
	if (text.charCodeAt(start) !== 0x22) return undefined;
	const keyEnd = jsonStringEnd(text, start);
	if (keyEnd === -1) return undefined;
	if (text.charCodeAt(keyEnd) !== 0x3a) return undefined;
	const valueStart = keyEnd + 1;
	const valueEnd = jsonValueEnd(text, valueStart);
	if (valueEnd === -1) return undefined;

	return { isKey: isRawJsonKey(text, start, keyEnd, key), valueStart, valueEnd };
}

/**
 * The `[start, end)` span of `key`'s value when the text is one compact object holding that key exactly once
 * at depth 1; `undefined` otherwise (no such key, a duplicate, or text the serializer would have written
 * differently), so the caller falls back to parsing. Strings are skipped escape-aware, so brackets, quotes
 * and nested `hasMore`/`data` keys inside values never confuse the depth count.
 */
function depth1JsonValueSpan(text: string, key: string): readonly [number, number] | undefined {
	if (text.charCodeAt(0) !== 0x7b) return undefined;
	let found: readonly [number, number] | undefined;
	let i = 1;
	while (i < text.length) {
		const member = depth1Member(text, key, i);
		if (member === undefined) return undefined;
		if (member.isKey) {
			if (found !== undefined) return undefined;
			found = [member.valueStart, member.valueEnd];
		}
		i = member.valueEnd;
		const code = text.charCodeAt(i);
		if (code === 0x2c) {
			i++;
			continue;
		}
		if (code === 0x7d) return i === text.length - 1 ? found : undefined;

		return undefined;
	}

	return undefined;
}

/** The raw JSON text of `key`'s depth-1 value in a compact object holding the key exactly once, else `undefined`. */
export function depth1JsonValue(text: string, key: string): string | undefined {
	const span = depth1JsonValueSpan(text, key);

	return span === undefined ? undefined : text.slice(span[0], span[1]);
}

/** 1.6 answered the whole inbox as an array; 1.7 answers a Page. The `data` array is spliced out of the answer text instead of parsing and re-serializing every row. */
export async function arrayOfDataReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const text = await response.text();
	const span = depth1JsonValueSpan(text, "data");
	if (span !== undefined && text.charCodeAt(span[0]) === 0x5b) {
		return jsonTextResponse(text.slice(span[0], span[1]));
	}
	const page: unknown = JSON.parse(text);
	const record = isRecord(page) ? page : {};

	return jsonResponse(Array.isArray(record.data) ? record.data : []);
}

export function param(parts: RequestParts, name: string): string {
	return parts.params[name] ?? "";
}

export function enc(value: string): string {
	return encodeURIComponent(value);
}

export function queryRecord(search: URLSearchParams, rename: Record<string, string> = {}): Record<string, string> {
	const record: Record<string, string> = {};
	for (const [key, value] of search) record[rename[key] ?? key] = value;

	return record;
}

export function bodyField(body: unknown, key: string): unknown {
	return isRecord(body) ? body[key] : undefined;
}

export function stringField(body: unknown, key: string): string {
	const value = bodyField(body, key);

	return typeof value === "string" ? value : "";
}

/** One 1.6 route finished both the sign-in challenge and the enrollment; the challenge cookie tells them apart. */
export function verifyTotpTarget(p: RequestParts): Target {
	if (p.cookie.includes(TWO_FACTOR_CHALLENGE_COOKIE)) {
		return { method: "POST", path: "/auth/two-factor/verify", body: { method: "totp", code: bodyField(p.body, "code") } };
	}

	return { method: "POST", path: "/me/two-factor/confirm", body: p.body };
}

/** One 1.6 route took the action in the body; 1.7 has one route per action. */
export function downloadsBulkTarget(p: RequestParts): Target {
	const action = bodyField(p.body, "action");
	const verb = action === "cancel" || action === "retry" ? action : "delete";

	return { method: "POST", path: `/me/downloads/bulk-${verb}`, body: { ids: bodyField(p.body, "jobIds") } };
}

export function watchStateTarget(p: RequestParts): Target {
	const path = bodyField(p.body, "watched") === true ? "/me/watched-history/bulk-create" : "/me/watched-history/bulk-delete";

	return { method: "POST", path, body: { ids: bodyField(p.body, "mediaFileIds") } };
}

/** `unreadOnly=true` of 1.6 is the 1.7 `read=false` filter. */
export function notificationsQuery(search: URLSearchParams): Record<string, string> {
	const record: Record<string, string> = {};
	for (const [key, value] of search) {
		if (key !== "unreadOnly") record[key] = value;
	}
	if (search.get("unreadOnly") === "true") record.read = "false";

	return record;
}

/** Marking (`PUT`) and clearing (`DELETE`) a flag of one series' Next Up preferences. */
export function nextUpRewrites(from: string, flag: "rejected" | "rewatch"): Rewrite[] {
	const patch = (p: RequestParts, value: boolean): Target => ({
		method: "PATCH",
		path: `/me/series/${enc(param(p, "metadataId"))}/preferences`,
		body: { nextUp: { [flag]: value } },
	});

	return [
		{ method: "PUT", from, to: (p) => patch(p, true), reply: nextUpReply(flag) },
		{ method: "DELETE", from, to: (p) => patch(p, false), reply: nextUpReply(flag) },
	];
}

/** One decoder for every legacy body; constructing one per request is measurable waste on uploads. */
const bodyDecoder = new TextDecoder();

/** Parsed JSON text, or `undefined` when the text is empty (or something that is not JSON). */
function parseBodyText(text: string): unknown {
	if (text === "") return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Parsed JSON body, or `undefined` when the request carries none (or something that is not JSON). */
export function parseBody(bytes: ArrayBuffer): unknown {
	return parseBodyText(bodyDecoder.decode(bytes));
}

/** The caller's parts, plus the body once a route has actually read it. Peeking never parses. */
export interface LazyRequestParts {
	parts: RequestParts;
	/** The parsed body when a route has read `parts.body`, otherwise `undefined`. Reading this never parses. */
	readonly parsedBody: unknown;
}

/** The query substring of a URL as sent: after the first `?` that precedes any `#`, cut at that `#`. */
function sliceRawQuery(url: string): string {
	const hashStart = url.indexOf("#");
	const queryStart = url.indexOf("?");
	if (queryStart === -1 || (hashStart !== -1 && hashStart < queryStart)) return "";

	return hashStart === -1 ? url.slice(queryStart + 1) : url.slice(queryStart + 1, hashStart);
}

/**
 * The caller's parts with the body, the parsed query and the cookie read lazily on first read (and memoized):
 * a route that never reads its body — a bodyless GET, a raw upload — never pays to decode bytes it discards,
 * a route that reads the body several times parses it once, an identity-query rewrite never pays to parse the
 * query at all (it forwards `rawQuery`, sliced once from the URL), and only the two-factor route, the one
 * that reads `parts.cookie`, ever pays for the header read. A plain string still works for callers that
 * already hold the cookie. Without bytes (`undefined`) a body read throws `OuterBodyRequiredError` instead,
 * so a caller that builds its target first can load the body only when the target actually reads it.
 */
export function lazyRequestParts(
	params: Record<string, string>,
	url: string,
	cookie: string | (() => string),
	bytes?: ArrayBuffer,
): LazyRequestParts {
	let parsedBody: unknown;
	let bodyParsed = false;
	let decodedText: string | undefined;
	let parsedQuery: URLSearchParams | undefined;
	let parsedCookie: string | undefined;
	const decodeBody = (): string => {
		if (bytes === undefined) throw new OuterBodyRequiredError("The caller's body has not been read yet");
		decodedText ??= bodyDecoder.decode(bytes);

		return decodedText;
	};
	const parts: RequestParts = {
		params,
		rawQuery: sliceRawQuery(url),
		get bodyText(): string {
			return decodeBody();
		},
		get cookie(): string {
			parsedCookie ??= typeof cookie === "string" ? cookie : cookie();

			return parsedCookie;
		},
		get query(): URLSearchParams {
			parsedQuery ??= getSearchParams(url);

			return parsedQuery;
		},
		get body(): unknown {
			if (!bodyParsed) {
				parsedBody = parseBodyText(decodeBody());
				bodyParsed = true;
			}

			return parsedBody;
		},
	};

	return {
		parts,
		get parsedBody(): unknown {
			return bodyParsed ? parsedBody : undefined;
		},
	};
}

export interface TargetRequestOptions {
	/**
	 * The dispatched answer will be parsed by a reply mapper or a composed run. Cached 1.7 answers compress
	 * at 1 KiB and above, and `response.json()` cannot read gzip bytes, so never ask for them; a pass-through
	 * answer keeps the caller's negotiated compression.
	 */
	parseAnswer?: boolean | undefined;
	/** The caller's parsed body, when a route has read it. A target body identical to it forwards the caller's bytes untouched instead of a parse-then-stringify round trip. */
	callerBody?: unknown;
}

/** A `.` or `..` path segment, raw or `%2e`-encoded: the pathname setter collapses both. */
const DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?=\/|$)/i;

/**
 * Whether the URL pathname setter would rewrite this target path: a dot segment, a C0 control, space,
 * DEL or non-ASCII character (all percent-encoded), or one of `" # < > ? \ ^ ` { }` (percent-encoded,
 * backslash read as `/`). A path it would not rewrite splices byte-identically, because the caller's URL
 * is already in serialized form and the query is serialized exactly as the setter received it before;
 * anything else goes through real URL parsing below.
 */
function pathNeedsUrl(path: string): boolean {
	if (DOT_SEGMENT.test(path)) return true;
	for (let i = 0; i < path.length; i++) {
		const code = path.charCodeAt(i);
		if (code <= 0x20 || code >= 0x7f) return true;
		switch (code) {
			case 0x22:
			case 0x23:
			case 0x3c:
			case 0x3e:
			case 0x3f:
			case 0x5c:
			case 0x5e:
			case 0x60:
			case 0x7b:
			case 0x7d:
				return true;
			default:
				break;
		}
	}

	return false;
}

/** The target URL: the caller's scheme and authority, the rewritten path and query, and its fragment as sent. */
function targetUrl(sourceUrl: string, target: Target): string {
	let query = "";
	if (target.rawQuery !== undefined) {
		query = target.rawQuery;
	} else if (target.query) {
		query = new URLSearchParams(target.query).toString();
	}
	const authorityStart = sourceUrl.indexOf("://");
	if (authorityStart === -1 || pathNeedsUrl(target.path)) {
		const url = new URL(sourceUrl);
		url.pathname = `/v1${target.path}`;
		url.search = query;

		return url.href;
	}

	const afterScheme = authorityStart + 3;
	let end = sourceUrl.indexOf("/", afterScheme);
	const queryStart = sourceUrl.indexOf("?", afterScheme);
	if (queryStart !== -1 && (end === -1 || queryStart < end)) end = queryStart;
	const hashStart = sourceUrl.indexOf("#", afterScheme);
	if (hashStart !== -1 && (end === -1 || hashStart < end)) end = hashStart;
	const origin = end === -1 ? sourceUrl : sourceUrl.slice(0, end);
	const fragment = hashStart === -1 ? "" : sourceUrl.slice(hashStart);

	return `${origin}/v1${target.path}${query === "" ? "" : `?${query}`}${fragment}`;
}

/** What a target forwards as its body: buffered bytes, or the caller's body stream for a streamed raw upload. */
type UploadBody = ArrayBuffer | ReadableStream<Uint8Array>;

export function targetRequest(source: Request, target: Target, upload: UploadBody, options: TargetRequestOptions = {}): Request {
	const url = targetUrl(source.url, target);
	const hasBody = target.body !== undefined || target.bodyText !== undefined;
	const unchanged = hasBody && options.callerBody !== undefined && target.body === options.callerBody;
	let payload: string | UploadBody | null = null;
	if (!target.raw) {
		if (target.bodyText !== undefined) payload = target.bodyText;
		else if (unchanged) payload = upload;
		else if (hasBody) payload = JSON.stringify(target.body);
	}
	// A raw target forwards `upload` untouched.
	const forwarded = target.raw ? upload : payload;
	const init: RequestInit & { duplex?: "half" } = { method: target.method, body: forwarded };
	if (forwarded instanceof ReadableStream) init.duplex = "half";

	// `new Request` copies the headers it is given, so the caller's are never mutated through the result.
	// When every adjustment below would be a no-op, pass them straight through instead of cloning first.
	const directHeaders =
		source.headers.get("content-length") === null &&
		(!options.parseAnswer || source.headers.get("accept-encoding") === null) &&
		(target.raw === true ||
			(hasBody ? source.headers.get("content-type") === "application/json" : source.headers.get("content-type") === null));
	if (directHeaders) return new Request(url, { ...init, headers: source.headers });

	const headers = new Headers(source.headers);
	headers.delete("content-length");
	if (options.parseAnswer) headers.delete("accept-encoding");
	if (target.raw) return new Request(url, { ...init, headers });
	if (hasBody) headers.set("content-type", "application/json");
	else headers.delete("content-type");

	return new Request(url, { ...init, headers, body: payload });
}

const reported = new Set<string>();

export function reportUse(route: string): void {
	if (reported.has(route)) return;
	reported.add(route);
	logger.info("A 1.6 API route was used", { route });
}

export function withDeprecation(response: Response): Response {
	response.headers.set(DEPRECATION_HEADER, "true");

	return response;
}

export type Dispatch = (request: Request) => Promise<Response>;

export const NO_BYTES = new ArrayBuffer(0);

/** The body of an answer that may be empty or `null` (an announcement that is not set). */
export async function bodyOf(response: Response): Promise<unknown> {
	const text = await response.text();
	if (text === "") return null;

	return JSON.parse(text);
}

interface MovedOptions {
	/** The 1.7 method, when it differs from the 1.6 one. */
	as?: LegacyMethod;
	/** The 1.7 query; the caller's own by default. */
	query?: (parts: RequestParts) => Record<string, string> | undefined;
	/** The 1.7 body; the caller's own by default. A `BodyTransform` may answer with raw JSON text instead of parsing. */
	body?: ((parts: RequestParts) => unknown) | BodyTransform;
	/** Forward the caller's bytes untouched (an upload). */
	raw?: boolean;
	reply?: Rewrite["reply"] | undefined;
}

const FILL_PARAM = /:(\w+)/g;

/**
 * Target methods that carry a body. Every method but GET: several DELETE targets read one (plugin
 * uninstall confirmation, plugin config reset keys, call-stats reset), and a GET target never does.
 */
const BODY_METHODS: ReadonlySet<LegacyMethod> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Templates memoized by `fillPathSegments`; the 161 moved routes are the working set, extras evict oldest-first. */
const MAX_FILL_PATH_TEMPLATES = 512;

/** A template split once into literal, name, literal, name… pieces (`String.split` with the capture kept). */
const fillPathSegments = new Map<string, string[]>();

/** `/admin/users/:id` with `:id` replaced by the matching (encoded) path parameter of the request. */
function fillPath(template: string, parts: RequestParts): string {
	let segments = fillPathSegments.get(template);
	if (segments === undefined) {
		segments = template.split(FILL_PARAM);
		if (fillPathSegments.size >= MAX_FILL_PATH_TEMPLATES) {
			const oldest = fillPathSegments.keys().next().value;
			if (oldest !== undefined) fillPathSegments.delete(oldest);
		}
		fillPathSegments.set(template, segments);
	}

	let path = segments[0] ?? "";
	for (let i = 1; i < segments.length; i += 2) {
		path += enc(parts.params[segments[i] ?? ""] ?? "");
		path += segments[i + 1] ?? "";
	}

	return path;
}

/**
 * A 1.6 route whose 1.7 counterpart only moved: the same path parameters, query and body unless `options` say
 * otherwise. `to` names the 1.7 path with the 1.6 route's parameter names.
 */
export function moved(method: LegacyMethod, from: string, to: string, options: MovedOptions = {}): Rewrite {
	return {
		method,
		from,
		to: (parts) => {
			const targetMethod = options.as ?? method;
			let body: unknown;
			let bodyText: string | undefined;
			if (typeof options.body === "function") {
				body = options.body(parts);
			} else if (options.body) {
				bodyText = options.body.bodyText(parts);
				if (bodyText === undefined) body = options.body.body(parts);
			} else if (BODY_METHODS.has(targetMethod) && options.raw !== true) {
				// The caller's own body, forwarded untouched by `targetRequest`; a raw upload never
				// reads it, so it never decodes it either.
				body = parts.body;
			}

			return {
				method: targetMethod,
				path: fillPath(to, parts),
				...(options.query ? { query: options.query(parts) } : { rawQuery: parts.rawQuery }),
				body,
				bodyText,
				raw: options.raw,
			};
		},
		...(options.reply ? { reply: options.reply } : {}),
	};
}
