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
	/** Forward the caller's bytes and content type untouched (an upload), instead of re-encoding `body` as JSON. */
	raw?: boolean | undefined;
}

interface RequestParts {
	params: Record<string, string>;
	query: URLSearchParams;
	body: unknown;
	/** The caller's `Cookie` header; some 1.6 routes meant two things and only the cookies tell which. */
	cookie: string;
}

interface Rewrite {
	method: LegacyMethod;
	/** The 1.6 path, relative to `/v1`. */
	from: string;
	to: (parts: RequestParts) => Target;
	/** Maps the 1.7 answer back to the 1.6 shape; without it the answer passes through unchanged. */
	reply?: (response: Response, parts: RequestParts) => Response | Promise<Response>;
}

/** Sent on every legacy answer so a client (or an operator reading logs) can tell the route is on its way out. */
const DEPRECATION_HEADER = "deprecation";

/** Better Auth keeps the sign-in two-factor challenge in a cookie whose name contains this. */
const TWO_FACTOR_CHALLENGE_COOKIE = "two_factor";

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

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
	const value: unknown = await response.json();

	return isRecord(value) ? value : {};
}

/** 1.6 answered a profile's PIN state as `{ hasPin }`; 1.7 puts the flag on the profile. */
async function pinStatusReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const profile = await jsonOf(response);

	return jsonResponse({ hasPin: profile.hasPin === true });
}

/** 1.6 answered a title's watched flag as `{ watched }`; 1.7 puts the status in the row's `state`. */
async function watchedReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const page = await jsonOf(response);
	const rows = Array.isArray(page.data) ? page.data : [];
	const first: unknown = rows[0];
	const state = isRecord(first) ? first.state : undefined;

	return jsonResponse({ watched: isRecord(state) && state.status === "watched" });
}

/** 1.6 answered a Next Up flag as `{ metadataId, <flag> }`; 1.7 answers the series preferences. */
function nextUpReply(flag: "rejected" | "rewatch"): (response: Response, parts: RequestParts) => Promise<Response> {
	return async (response, parts) => {
		if (!response.ok) return response;
		const preferences = await jsonOf(response);
		const nextUp = isRecord(preferences.nextUp) ? preferences.nextUp : {};

		return jsonResponse({ metadataId: param(parts, "metadataId"), [flag]: nextUp[flag] === true });
	};
}

/** 1.6 answered how many playback sessions were closed; 1.7 answers one result per session. */
async function closedSessionsReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const body = await jsonOf(response);
	const results = Array.isArray(body.results) ? body.results : [];

	return jsonResponse({ closed: results.filter((result) => isRecord(result) && result.ok === true).length });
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

function stringField(body: unknown, key: string): string {
	const value = bodyField(body, key);

	return typeof value === "string" ? value : "";
}

/** One 1.6 route finished both the sign-in challenge and the enrollment; the challenge cookie tells them apart. */
function verifyTotpTarget(p: RequestParts): Target {
	if (p.cookie.includes(TWO_FACTOR_CHALLENGE_COOKIE)) {
		return { method: "POST", path: "/auth/two-factor/verify", body: { method: "totp", code: bodyField(p.body, "code") } };
	}

	return { method: "POST", path: "/me/two-factor/confirm", body: p.body };
}

function watchStateTarget(p: RequestParts): Target {
	const path = bodyField(p.body, "watched") === true ? "/me/watched-history/bulk-create" : "/me/watched-history/bulk-delete";

	return { method: "POST", path, body: { mediaFileIds: bodyField(p.body, "mediaFileIds") } };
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
	{
		method: "POST",
		from: "/profiles",
		to: (p) => ({ method: "POST", path: "/me/profiles", query: queryRecord(p.query), body: p.body }),
	},
	{
		method: "PATCH",
		from: "/profiles/:profileId",
		to: (p) => ({ method: "PATCH", path: `/me/profiles/${enc(param(p, "profileId"))}`, query: queryRecord(p.query), body: p.body }),
	},
	{
		method: "GET",
		from: "/profiles/policies",
		to: () => ({ method: "GET", path: "/profile-policies" }),
	},
	{
		method: "GET",
		from: "/profiles/:profileId/pin",
		to: (p) => ({ method: "GET", path: `/me/profiles/${enc(param(p, "profileId"))}` }),
		reply: pinStatusReply,
	},
	{
		method: "POST",
		from: "/profiles/switch",
		to: (p) => ({ method: "PATCH", path: "/me/sessions/current", body: p.body }),
	},
	{
		method: "GET",
		from: "/profiles/:profileId/preferences",
		to: (p) => ({ method: "GET", path: `/me/profiles/${enc(param(p, "profileId"))}/preferences` }),
	},
	{
		method: "PATCH",
		from: "/profiles/:profileId/preferences",
		to: (p) => ({ method: "PATCH", path: `/me/profiles/${enc(param(p, "profileId"))}/preferences`, body: p.body }),
	},
	{
		method: "POST",
		from: "/profiles/:profileId/avatar",
		to: (p) => ({ method: "PUT", path: `/me/profiles/${enc(param(p, "profileId"))}/avatar`, raw: true }),
	},
	// Account security moved under /me; the password and two-factor answers keep their shapes.
	{ method: "POST", from: "/auth/change-password", to: (p) => ({ method: "PUT", path: "/me/password", body: p.body }) },
	{ method: "POST", from: "/auth/two-factor/enable", to: (p) => ({ method: "POST", path: "/me/two-factor", body: p.body }) },
	{ method: "POST", from: "/auth/two-factor/disable", to: (p) => ({ method: "POST", path: "/me/two-factor/disable", body: p.body }) },
	{
		method: "POST",
		from: "/auth/two-factor/generate-backup-codes",
		to: (p) => ({ method: "POST", path: "/me/two-factor/backup-codes", body: p.body }),
	},
	{ method: "POST", from: "/auth/two-factor/verify-totp", to: verifyTotpTarget },
	// Public configuration and catalog reads.
	{ method: "GET", from: "/setup/status", to: () => ({ method: "GET", path: "/setup" }) },
	{ method: "GET", from: "/catalog/filter-options", to: () => ({ method: "GET", path: "/metadata/filter-options" }) },
	{ method: "GET", from: "/discover/upcoming", to: (p) => ({ method: "GET", path: "/calendar", query: queryRecord(p.query) }) },
	// Downloads are caller-owned.
	{ method: "GET", from: "/downloads", to: (p) => ({ method: "GET", path: "/me/downloads", query: queryRecord(p.query) }) },
	{ method: "POST", from: "/downloads/prepare", to: (p) => ({ method: "POST", path: "/me/downloads", body: p.body }) },
	// Title state of the caller.
	{
		method: "GET",
		from: "/metadata/:metadataId/progress",
		to: (p) => ({ method: "GET", path: `/me/series/${enc(param(p, "metadataId"))}/progress` }),
	},
	{
		method: "GET",
		from: "/me/watched-history/:metadataId/watched",
		to: (p) => ({
			method: "GET",
			path: "/metadata",
			query: { metadataIds: param(p, "metadataId"), include: "state", fields: "id", limit: "1" },
		}),
		reply: watchedReply,
	},
	{
		method: "POST",
		from: "/me/ratings",
		to: (p) => ({
			method: "PUT",
			path: `/me/ratings/${enc(stringField(p.body, "metadataId"))}`,
			body: { rating: bodyField(p.body, "rating"), ratingValue: bodyField(p.body, "ratingValue") },
		}),
	},
	{ method: "POST", from: "/me/watch-state/bulk", to: watchStateTarget },
	{
		method: "POST",
		from: "/me/watchlist",
		to: (p) => ({ method: "PUT", path: `/me/watchlist/${enc(stringField(p.body, "metadataId"))}` }),
		reply: successReply,
	},
	// Next Up choices are flags of the series preferences.
	...nextUpRewrites("/me/next-up/rejections/:metadataId", "rejected"),
	...nextUpRewrites("/me/next-up/rewatch/:metadataId", "rewatch"),
	{
		method: "DELETE",
		from: "/playback-sessions/mine",
		to: () => ({ method: "POST", path: "/me/playback-sessions/bulk-delete", body: { all: true } }),
		reply: closedSessionsReply,
	},
];

/** Marking (`PUT`) and clearing (`DELETE`) a flag of one series' Next Up preferences. */
function nextUpRewrites(from: string, flag: "rejected" | "rewatch"): Rewrite[] {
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
function parseBody(bytes: ArrayBuffer): unknown {
	const text = new TextDecoder().decode(bytes);
	if (text === "") return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function targetRequest(source: Request, target: Target, upload: ArrayBuffer): Request {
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

function reportUse(route: string): void {
	if (reported.has(route)) return;
	reported.add(route);
	logger.info("A 1.6 API route was used", { route });
}

function withDeprecation(response: Response): Response {
	const headers = new Headers(response.headers);
	headers.set(DEPRECATION_HEADER, "true");

	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

type Dispatch = (request: Request) => Promise<Response>;

const NO_BYTES = new ArrayBuffer(0);

/** The body of an answer that may be empty or `null` (an announcement that is not set). */
async function bodyOf(response: Response): Promise<unknown> {
	const text = await response.text();
	if (text === "") return null;

	return JSON.parse(text);
}

/**
 * 1.6 answered the whole viewer in one `GET /bootstrap`. 1.7 has no such view, so this reads the same resources the
 * website composes (server, setup and announcement, then the caller's identity, permissions, navigation and
 * preferences) and returns them in the 1.6 shape. A caller without a session gets `session: null`, as before.
 */
async function composeBootstrap(request: Request, dispatch: Dispatch): Promise<Response> {
	const get = (path: string, query?: Record<string, string>): Promise<Response> =>
		dispatch(targetRequest(request, { method: "GET", path, query }, NO_BYTES));
	const [server, setup, announcement] = await Promise.all([
		get("/server", { include: "capabilities" }),
		get("/setup"),
		get("/announcement"),
	]);
	const failed = [server, setup].find((answer) => !answer.ok);
	if (failed) return failed;

	// No announcement set is a 404 in 1.7 and `null` in 1.6.
	let announcementBody: unknown = null;
	if (announcement.ok) announcementBody = await bodyOf(announcement);
	const [setupBody, serverBody] = await Promise.all([jsonOf(setup), jsonOf(server)]);
	const base = {
		server: { ...serverBody, capabilities: isRecord(serverBody.capabilities) ? serverBody.capabilities : {} },
		setup: setupBody,
		announcement: announcementBody,
	};
	const signedOut = { ...base, session: null, navigation: { admin: [], user: [], hidden: [], pluginPages: [] }, preferences: null };
	if (setupBody.next === "setup" || setupBody.next === "login") return jsonResponse(signedOut);

	const [me, permissions, navigation] = await Promise.all([get("/me"), get("/me/permissions"), get("/me/navigation")]);
	if (me.status === 401) return jsonResponse(signedOut);
	const failedAccount = [me, permissions, navigation].find((answer) => !answer.ok);
	if (failedAccount) return failedAccount;

	const meBody = await jsonOf(me);
	const profile = isRecord(meBody.profile) ? meBody.profile : null;
	let preferences: unknown = null;
	if (profile) {
		const profileId = typeof profile.id === "string" ? profile.id : "";
		const effective = await get(`/me/profiles/${enc(profileId)}/preferences`);
		if (!effective.ok) return effective;
		preferences = { effective: await jsonOf(effective) };
	}
	if (!meBody.user) return jsonResponse(signedOut);

	return jsonResponse({
		...base,
		session: { user: meBody.user, profile, ...(await jsonOf(permissions)) },
		navigation: await jsonOf(navigation),
		preferences,
	});
}

/**
 * The legacy routes, hidden from the contract. `dispatch` is the 1.7 API router; it is passed in so the legacy
 * routes sit beside it on the root app and never enter the route table the SDK contract is checked against.
 */
export function createLegacyApiRoutes(dispatch: Dispatch): Elysia<"/v1"> {
	const app = new Elysia({ name: "LegacyApi1_6", prefix: "/v1" });
	const hidden = { detail: { hide: true }, parse: "none" } as const;
	app.get(
		"/bootstrap",
		async ({ request }) => {
			reportUse("GET /v1/bootstrap");

			return withDeprecation(await composeBootstrap(request, dispatch));
		},
		hidden,
	);
	for (const rewrite of REWRITES) {
		app.route(
			rewrite.method,
			rewrite.from,
			async ({ request, params }) => {
				reportUse(`${rewrite.method} /v1${rewrite.from}`);
				const bytes = await request.arrayBuffer();
				const parts: RequestParts = {
					params,
					query: new URL(request.url).searchParams,
					body: parseBody(bytes),
					cookie: request.headers.get("cookie") ?? "",
				};
				const answer = await dispatch(targetRequest(request, rewrite.to(parts), bytes));
				if (!rewrite.reply) return withDeprecation(answer);

				return withDeprecation(await rewrite.reply(answer, parts));
			},
			hidden,
		);
	}

	return app;
}
