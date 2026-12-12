import { logger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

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
	body?: unknown;
	/** Forward the caller's bytes and content type untouched (an upload), instead of re-encoding `body` as JSON. */
	raw?: boolean | undefined;
}

export interface RequestParts {
	params: Record<string, string>;
	query: URLSearchParams;
	body: unknown;
	/** The caller's `Cookie` header; some 1.6 routes meant two things and only the cookies tell which. */
	cookie: string;
}

/** A 1.6 route that needs more than one 1.7 call (or a decision between calls) to answer. */
export interface Composed {
	method: LegacyMethod;
	/** The 1.6 path, relative to `/v1`. */
	from: string;
	run: (request: Request, parts: RequestParts, dispatch: Dispatch) => Promise<Response>;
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

/** 1.6 answered the whole inbox as an array; 1.7 answers a Page. */
export async function arrayOfDataReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const page = await jsonOf(response);

	return jsonResponse(Array.isArray(page.data) ? page.data : []);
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

	return { method: "POST", path: `/me/downloads/bulk-${verb}`, body: { jobIds: bodyField(p.body, "jobIds") } };
}

export function watchStateTarget(p: RequestParts): Target {
	const path = bodyField(p.body, "watched") === true ? "/me/watched-history/bulk-create" : "/me/watched-history/bulk-delete";

	return { method: "POST", path, body: { mediaFileIds: bodyField(p.body, "mediaFileIds") } };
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

/** Parsed JSON body, or `undefined` when the request carries none (or something that is not JSON). */
export function parseBody(bytes: ArrayBuffer): unknown {
	const text = new TextDecoder().decode(bytes);
	if (text === "") return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

export function targetRequest(source: Request, target: Target, upload: ArrayBuffer): Request {
	const url = new URL(source.url);
	url.pathname = `/v1${target.path}`;
	url.search = new URLSearchParams(target.query).toString();
	const headers = new Headers(source.headers);
	headers.delete("content-length");
	if (target.raw) return new Request(url, { method: target.method, headers, body: upload });
	const hasBody = target.body !== undefined;
	if (hasBody) headers.set("content-type", "application/json");
	else headers.delete("content-type");

	return new Request(url, { method: target.method, headers, body: hasBody ? JSON.stringify(target.body) : null });
}

const reported = new Set<string>();

export function reportUse(route: string): void {
	if (reported.has(route)) return;
	reported.add(route);
	logger.info("A 1.6 API route was used", { route });
}

export function withDeprecation(response: Response): Response {
	const headers = new Headers(response.headers);
	headers.set(DEPRECATION_HEADER, "true");

	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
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
	/** The 1.7 body; the caller's own by default. */
	body?: (parts: RequestParts) => unknown;
	/** Forward the caller's bytes untouched (an upload). */
	raw?: boolean;
	reply?: Rewrite["reply"] | undefined;
}

const FILL_PARAM = /:(\w+)/g;

/** `/admin/users/:id` with `:id` replaced by the matching (encoded) path parameter of the request. */
function fillPath(template: string, parts: RequestParts): string {
	return template.replaceAll(FILL_PARAM, (_, name: string) => enc(parts.params[name] ?? ""));
}

/**
 * A 1.6 route whose 1.7 counterpart only moved: the same path parameters, query and body unless `options` say
 * otherwise. `to` names the 1.7 path with the 1.6 route's parameter names.
 */
export function moved(method: LegacyMethod, from: string, to: string, options: MovedOptions = {}): Rewrite {
	return {
		method,
		from,
		to: (parts) => ({
			method: options.as ?? method,
			path: fillPath(to, parts),
			query: options.query ? options.query(parts) : queryRecord(parts.query),
			body: options.body ? options.body(parts) : parts.body,
			raw: options.raw,
		}),
		...(options.reply ? { reply: options.reply } : {}),
	};
}

/** The caller's body with `extra` merged over it (an object body only). */
export function withBody(extra: Record<string, unknown>): (parts: RequestParts) => unknown {
	return (parts) => ({ ...(isRecord(parts.body) ? parts.body : {}), ...extra });
}
