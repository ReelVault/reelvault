import Elysia from "elysia";
import { logger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

/**
 * Backward compatibility for clients that still speak the 1.6 API (the mobile and TV app until its update is
 * installed). Every route here is a thin translation onto the 1.7 route that owns the behavior: it rewrites the
 * method, path, query and body, dispatches to the real router, and maps the answer back to the 1.6 wire shape.
 * No rule lives here, so authorization, rate limits and validation are the 1.7 route's own.
 *
 * The routes are hidden from OpenAPI and absent from the SDK. Delete this file (and its mount in
 * `http-app.factory.ts`) once the 1.6 clients are gone.
 */

type LegacyMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface Target {
	method: LegacyMethod;
	path: string;
	query?: Record<string, string> | undefined;
	body?: unknown;
}

interface RequestParts {
	params: Record<string, string>;
	query: URLSearchParams;
	body: unknown;
}

interface Rewrite {
	method: LegacyMethod;
	/** The 1.6 path, relative to `/v1`. */
	from: string;
	to: (parts: RequestParts) => Target;
	/** Maps the 1.7 answer back to the 1.6 shape; without it the answer passes through unchanged. */
	reply?: (response: Response) => Response | Promise<Response>;
}

/** Sent on every legacy answer so a client (or an operator reading logs) can tell the route is on its way out. */
const DEPRECATION_HEADER = "deprecation";

function jsonResponse(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

/** A 1.6 mutation answered `{ success: true }`; 1.7 answers 204. Errors keep their 1.7 envelope. */
function successReply(response: Response): Response {
	if (!response.ok) return response;

	return jsonResponse({ success: true });
}

/** 1.6 answered `{ deleted: n }` for a single notification. */
function deletedOneReply(response: Response): Response {
	if (!response.ok) return response;

	return jsonResponse({ deleted: 1 });
}

async function unreadCountReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const page: unknown = await response.json();
	const total = isRecord(page) && typeof page.total === "number" ? page.total : 0;

	return jsonResponse({ count: total });
}

function param(parts: RequestParts, name: string): string {
	return parts.params[name] ?? "";
}

function enc(value: string): string {
	return encodeURIComponent(value);
}

function queryRecord(search: URLSearchParams, rename: Record<string, string> = {}): Record<string, string> {
	const record: Record<string, string> = {};
	for (const [key, value] of search) record[rename[key] ?? key] = value;

	return record;
}

function bodyField(body: unknown, key: string): unknown {
	return isRecord(body) ? body[key] : undefined;
}

/** `unreadOnly=true` of 1.6 is the 1.7 `read=false` filter. */
function notificationsQuery(search: URLSearchParams): Record<string, string> {
	const record: Record<string, string> = {};
	for (const [key, value] of search) {
		if (key !== "unreadOnly") record[key] = value;
	}
	if (search.get("unreadOnly") === "true") record.read = "false";

	return record;
}

const REWRITES: readonly Rewrite[] = [
	// Sessions moved from /auth to /me.
	{ method: "GET", from: "/auth/sessions", to: (p) => ({ method: "GET", path: "/me/sessions", query: queryRecord(p.query) }) },
	{
		method: "DELETE",
		from: "/auth/sessions/:sessionId",
		to: (p) => ({ method: "DELETE", path: `/me/sessions/${enc(param(p, "sessionId"))}` }),
		reply: successReply,
	},
	{
		method: "DELETE",
		from: "/auth/sessions",
		to: () => ({ method: "POST", path: "/me/sessions/revoke-others" }),
		reply: successReply,
	},
	// Continue watching pins became a sub-resource of the title.
	{
		method: "PUT",
		from: "/me/continue-watching/pins/:metadataId",
		to: (p) => ({ method: "PUT", path: `/me/continue-watching/${enc(param(p, "metadataId"))}/pin` }),
		reply: successReply,
	},
	{
		method: "DELETE",
		from: "/me/continue-watching/pins/:metadataId",
		to: (p) => ({ method: "DELETE", path: `/me/continue-watching/${enc(param(p, "metadataId"))}/pin` }),
		reply: successReply,
	},
	// Playback progress is addressed by media file under /me/playback-progress.
	{
		method: "PUT",
		from: "/me/media-files/:mediaFileId/playback-progress",
		to: (p) => ({ method: "PUT", path: `/me/playback-progress/${enc(param(p, "mediaFileId"))}`, body: p.body }),
		reply: successReply,
	},
	{
		method: "DELETE",
		from: "/me/media-files/:mediaFileId/playback-progress",
		to: (p) => ({ method: "DELETE", path: `/me/playback-progress/${enc(param(p, "mediaFileId"))}`, query: queryRecord(p.query) }),
		reply: successReply,
	},
	// Insights and the yearly recap left /me/watched-history.
	{
		method: "GET",
		from: "/me/watched-history/insights",
		to: (p) => ({ method: "GET", path: "/me/insights", query: queryRecord(p.query) }),
	},
	{ method: "GET", from: "/me/watched-history/wrapped", to: (p) => ({ method: "GET", path: "/me/wrapped", query: queryRecord(p.query) }) },
	// Notifications moved under /me; the inbox is one Page.
	{
		method: "GET",
		from: "/notifications/page",
		to: (p) => ({ method: "GET", path: "/me/notifications", query: notificationsQuery(p.query) }),
	},
	{
		method: "GET",
		from: "/notifications/unread-count",
		to: () => ({ method: "GET", path: "/me/notifications", query: { read: "false", limit: "1" } }),
		reply: unreadCountReply,
	},
	{
		method: "PATCH",
		from: "/notifications/:notificationId",
		to: (p) => ({ method: "PATCH", path: `/me/notifications/${enc(param(p, "notificationId"))}`, body: { read: true } }),
		reply: successReply,
	},
	{
		method: "PATCH",
		from: "/notifications",
		to: (p) => ({
			method: "POST",
			path: "/me/notifications/bulk-update",
			body: { all: true, type: bodyField(p.body, "type"), patch: { read: true } },
		}),
		reply: successReply,
	},
	{
		method: "DELETE",
		from: "/notifications/:notificationId",
		to: (p) => ({ method: "DELETE", path: `/me/notifications/${enc(param(p, "notificationId"))}` }),
		reply: deletedOneReply,
	},
	{ method: "POST", from: "/notifications/delete", to: (p) => ({ method: "POST", path: "/me/notifications/bulk-delete", body: p.body }) },
	// Push devices are a /me collection.
	{ method: "POST", from: "/notifications/devices", to: (p) => ({ method: "POST", path: "/me/push-devices", body: p.body }) },
	{
		method: "DELETE",
		from: "/notifications/devices/:deviceId",
		to: (p) => ({ method: "DELETE", path: `/me/push-devices/${enc(param(p, "deviceId"))}` }),
		reply: successReply,
	},
	// Profiles are caller-owned, so they live under /me.
	{
		method: "DELETE",
		from: "/profiles/:profileId",
		to: (p) => ({ method: "DELETE", path: `/me/profiles/${enc(param(p, "profileId"))}` }),
		reply: successReply,
	},
];

/** Parsed JSON body, or `undefined` when the request carries none (or something that is not JSON). */
async function readBody(request: Request): Promise<unknown> {
	const text = await request.text();
	if (text === "") return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function targetRequest(source: Request, target: Target): Request {
	const url = new URL(source.url);
	url.pathname = `/v1${target.path}`;
	url.search = new URLSearchParams(target.query).toString();
	const headers = new Headers(source.headers);
	headers.delete("content-length");
	const hasBody = target.body !== undefined;
	if (hasBody) headers.set("content-type", "application/json");
	else headers.delete("content-type");

	return new Request(url, { method: target.method, headers, body: hasBody ? JSON.stringify(target.body) : null });
}

const reported = new Set<string>();

function reportUse(rewrite: Rewrite): void {
	const route = `${rewrite.method} /v1${rewrite.from}`;
	if (reported.has(route)) return;
	reported.add(route);
	logger.info("A 1.6 API route was used", { route });
}

function withDeprecation(response: Response): Response {
	const headers = new Headers(response.headers);
	headers.set(DEPRECATION_HEADER, "true");

	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The legacy routes, hidden from the contract. `dispatch` is the 1.7 API router; it is passed in so the legacy
 * routes sit beside it on the root app and never enter the route table the SDK contract is checked against.
 */
export function createLegacyApiRoutes(dispatch: (request: Request) => Promise<Response>): Elysia<"/v1"> {
	const app = new Elysia({ name: "LegacyApi1_6", prefix: "/v1" });
	for (const rewrite of REWRITES) {
		app.route(
			rewrite.method,
			rewrite.from,
			async ({ request, params }) => {
				reportUse(rewrite);
				const body = await readBody(request);
				const target = rewrite.to({ params, query: new URL(request.url).searchParams, body });
				const answer = await dispatch(targetRequest(request, target));
				if (!rewrite.reply) return withDeprecation(answer);

				return withDeprecation(await rewrite.reply(answer));
			},
			{ detail: { hide: true }, parse: "none" },
		);
	}

	return app;
}
