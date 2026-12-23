import { peekAllowsAdminAccess } from "@/api/middleware/auth/auth.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

import {
	arrayOfDataReply,
	bodyField,
	type Composed,
	depth1JsonValue,
	type Dispatch,
	enc,
	jsonOf,
	jsonResponse,
	jsonTextResponse,
	NO_BYTES,
	param,
	queryRecord,
	type RequestParts,
	type Rewrite,
	stringField,
	type Target,
	targetRequest,
} from "./api-1-6.utils";

/** The entity kinds the 1.6 global search grouped its answer by. */
const GLOBAL_SEARCH_TYPES = "movie,tv_show,person,collection,genre";

function rowsOf(page: Record<string, unknown>): unknown[] {
	return Array.isArray(page.data) ? page.data : [];
}

function idsOf(search: URLSearchParams): string {
	return search.get("ids") ?? "";
}

/** 1.6 sent the ids of a card grid as `ids=a,b`; 1.7 asks the catalog for them with `include=state`. */
function stateQuery(search: URLSearchParams): Record<string, string> {
	return { metadataIds: idsOf(search), include: "state", fields: "id", limit: "50" };
}

/** Each row of the catalog answer carries the profile's `state`; `pick` turns it into one 1.6 status entry. */
function statusesReply(pick: (id: string, state: Record<string, unknown>) => Record<string, unknown>) {
	return async (response: Response): Promise<Response> => {
		if (!response.ok) return response;
		const statuses: Array<Record<string, unknown>> = [];
		for (const row of rowsOf(await jsonOf(response))) {
			if (isRecord(row) && typeof row.id === "string" && isRecord(row.state)) statuses.push(pick(row.id, row.state));
		}

		return jsonResponse({ statuses });
	};
}

/** 1.6 answered the distinct catalog statuses as plain strings; 1.7 answers them inside the filter options. */
async function statusStringsReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const options = await jsonOf(response);
	const statuses = Array.isArray(options.statuses) ? options.statuses : [];

	return jsonResponse({ statuses: statuses.flatMap((entry) => (isRecord(entry) && typeof entry.value === "string" ? [entry.value] : [])) });
}

/** 1.6 answered one list per entity kind; 1.7 answers one flat list of hits that each name their kind. */
async function globalSearchReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const groups: Record<"titles" | "people" | "collections" | "genres", unknown[]> = { titles: [], people: [], collections: [], genres: [] };
	for (const hit of rowsOf(await jsonOf(response))) {
		if (!isRecord(hit)) continue;
		if (hit.type === "movie" || hit.type === "tv_show") groups.titles.push({ id: hit.id, title: hit.title, type: hit.type });
		if (hit.type === "person") groups.people.push({ id: hit.id, name: hit.title });
		if (hit.type === "collection") groups.collections.push({ id: hit.id, name: hit.title });
		if (hit.type === "genre") groups.genres.push({ id: hit.id, name: hit.title });
	}

	return jsonResponse(groups);
}

/** 1.6 answered the plan alone; 1.7 answers the whole queue result, whose `plan` is the same object. */
async function smartPlanReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const text = await response.text();
	const plan = depth1JsonValue(text, "plan");
	if (plan?.charCodeAt(0) === 0x7b) return jsonTextResponse(plan);
	const parsed: unknown = JSON.parse(text);
	const result = isRecord(parsed) ? parsed : {};

	return jsonResponse(isRecord(result.plan) ? result.plan : result);
}

function fileDelayTarget(p: RequestParts, subtitleDelayMs: unknown): Target {
	return { method: "PATCH", path: `/me/media-files/${enc(param(p, "mediaFileId"))}/preferences`, body: { subtitleDelayMs } };
}

function seriesDelayTarget(p: RequestParts, subtitleDelayMs: unknown): Target {
	return { method: "PATCH", path: `/me/series/${enc(param(p, "metadataId"))}/preferences`, body: { subtitleDelayMs } };
}

/** 1.6 answered a series' subtitle delay as `{ metadataId, subtitleDelayMs }`; 1.7 answers the series preferences. */
async function seriesDelayReply(response: Response, parts: RequestParts): Promise<Response> {
	if (!response.ok) return response;
	const preferences = await jsonOf(response);

	return jsonResponse({ metadataId: param(parts, "metadataId"), subtitleDelayMs: preferences.subtitleDelayMs ?? 0 });
}

/** 1.6 toggled the watchlist in one call; the default list is set and cleared, so the current membership decides. */
async function toggleWatchlist(request: Request, parts: RequestParts, dispatch: Dispatch): Promise<Response> {
	const metadataId = stringField(parts.body, "metadataId");
	const path = `/me/playlists/default/items/${enc(metadataId)}`;
	const current = await dispatch(targetRequest(request, { method: "GET", path }, NO_BYTES, { parseAnswer: true }));
	if (!current.ok) return current;
	const wasOnList = (await jsonOf(current)).inDefaultList === true;
	const target = wasOnList
		? ({ method: "DELETE", path } as const)
		: ({ method: "POST", path: "/me/playlists/default/items", body: { metadataId } } as const);
	const changed = await dispatch(targetRequest(request, target, NO_BYTES, { parseAnswer: true }));

	return changed.ok ? jsonResponse({ added: !wasOnList }) : changed;
}

/** The body of a 1.6 provider search as the query of the 1.7 lookup (`title` became `q`). */
function metadataLookupTarget(p: RequestParts): Target {
	const query: Record<string, string> = {};
	for (const key of ["type", "year", "providerId", "externalId"]) {
		const value = bodyField(p.body, key);
		if (typeof value === "string" || typeof value === "number") query[key] = String(value);
	}
	const title = bodyField(p.body, "title");
	if (typeof title === "string") query.q = title;

	return { method: "GET", path: "/lookup/metadata", query };
}

function subtitleLookupTarget(p: RequestParts): Target {
	const languages = bodyField(p.body, "languages");
	const language = Array.isArray(languages) && typeof languages[0] === "string" ? languages[0] : undefined;

	return {
		method: "GET",
		path: "/lookup/subtitles",
		query: { mediaFileId: stringField(p.body, "mediaFileId"), ...(language ? { language } : {}) },
	};
}

function smartTarget(p: RequestParts, dryRun: boolean): Target {
	const body = isRecord(p.body) ? p.body : {};

	return { method: "POST", path: "/me/downloads/bulk-create", body: { ...body, scope: "next-episodes", dryRun } };
}

/**
 * The admin system read answers only an administrator, so a legacy refresh checks it before running synchronously.
 * A verdict the outer derive already resolved that passes the shell's own checks exactly skips that dispatch;
 * every other caller keeps the dispatch, so its refusal envelope stays byte-exact.
 */
async function adminGuard(request: Request, dispatch: Dispatch): Promise<Response | undefined> {
	if (await peekAllowsAdminAccess(request)) return undefined;
	const guard = await dispatch(targetRequest(request, { method: "GET", path: "/admin/system" }, NO_BYTES, { parseAnswer: true }));

	return guard.ok ? undefined : guard;
}

/** 1.6 refreshed one title's artwork synchronously; 1.7 queues that refresh, so the legacy route runs it itself. */
async function refreshImagesLegacy(request: Request, parts: RequestParts, dispatch: Dispatch): Promise<Response> {
	const refused = await adminGuard(request, dispatch);
	if (refused) return refused;

	const force = bodyField(parts.body, "force");
	const result = await metadataService.refreshImages(
		param(parts, "metadataId"),
		{ force: typeof force === "boolean" ? force : true },
		request.signal,
	);

	return jsonResponse(result);
}

/** 1.6 refreshed several titles' artwork synchronously, reporting each id; 1.7 has no bulk artwork route, so this runs it itself. */
async function bulkRefreshImagesLegacy(request: Request, parts: RequestParts, dispatch: Dispatch): Promise<Response> {
	const refused = await adminGuard(request, dispatch);
	if (refused) return refused;

	const ids = bodyField(parts.body, "ids");
	const result = await metadataService.refreshImagesMany(
		Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [],
		request.signal,
	);

	// 1.6 reported each title as `{ id, ok, code? }`; the service now answers the bulk envelope.
	const results: unknown[] = [];
	for (const row of result.results) {
		results.push({
			id: row.id,
			ok: row.status === "ok",
			...(typeof row.code === "string" ? { code: row.code } : {}),
		});
	}

	return jsonResponse({ results });
}

/**
 * 1.6 uploaded one artwork kind in a multipart body (`type`, `file`); 1.7 puts the kind in
 * the path, so this rebuilds the form without `type` and dispatches to the PUT route.
 */
async function metadataImageUploadLegacy(request: Request, parts: RequestParts, dispatch: Dispatch): Promise<Response> {
	let form: FormData;
	try {
		form = await request.formData();
	} catch (error) {
		throw new DomainError("validation", "Legacy artwork upload must be a multipart form", {
			cause: error,
			code: "validation.invalid_request",
		});
	}
	const type = form.get("type");
	const file = form.get("file");
	const body = new FormData();
	if (file instanceof File) body.set("file", file, file.name);
	const headers = new Headers(request.headers);
	// The rebuilt form gets its own multipart boundary and length.
	headers.delete("content-type");
	headers.delete("content-length");
	const url = new URL(`/v1/metadata/${enc(param(parts, "metadataId"))}/images/${enc(typeof type === "string" ? type : "")}`, request.url);

	return await dispatch(new Request(url, { method: "PUT", headers, body }));
}

/** The 1.6 routes of titles: statuses, search, subtitle delays, smart downloads and the watchlist toggle. */
export const TITLE_REWRITES: ReadonlyArray<Rewrite | Composed> = [
	{
		method: "GET",
		from: "/me/watch-statuses",
		to: (p) => ({ method: "GET", path: "/metadata", query: stateQuery(p.query) }),
		reply: statusesReply((metadataId, state) => ({ metadataId, status: state.status, progressPercent: state.progressPercent })),
	},
	{
		method: "GET",
		from: "/me/watchlist/statuses",
		// The 1.6 route answered from a private 10-second response cache; keep the same budget.
		route: { cache: { maxAge: 10, private: true }, deduplicate: true },
		to: (p) => ({ method: "GET", path: "/metadata", query: stateQuery(p.query) }),
		reply: statusesReply((metadataId, state) => ({ metadataId, inWatchlist: state.inDefaultList === true })),
	},
	{ method: "GET", from: "/metadata/statuses", to: () => ({ method: "GET", path: "/metadata/filter-options" }), reply: statusStringsReply },
	{
		method: "GET",
		from: "/metadata/search/global",
		to: (p) => ({ method: "GET", path: "/search", query: { ...queryRecord(p.query), types: GLOBAL_SEARCH_TYPES } }),
		reply: globalSearchReply,
	},
	{ method: "GET", from: "/discover/top10", to: (p) => ({ method: "GET", path: "/discover/popular", rawQuery: p.rawQuery }) },
	{ method: "POST", from: "/providers/search", to: metadataLookupTarget },
	{ method: "POST", from: "/subtitles/search", to: subtitleLookupTarget },
	// Subtitle delays are fields of the media-file and series preferences.
	{
		method: "GET",
		from: "/me/media-files/:mediaFileId/subtitle-delay",
		to: (p) => ({ method: "GET", path: `/me/media-files/${enc(param(p, "mediaFileId"))}/preferences` }),
	},
	{ method: "PUT", from: "/me/media-files/:mediaFileId/subtitle-delay", to: (p) => fileDelayTarget(p, bodyField(p.body, "delayMs")) },
	{ method: "DELETE", from: "/me/media-files/:mediaFileId/subtitle-delay", to: (p) => fileDelayTarget(p, null) },
	// One artwork write per kind: the candidates read and the PUT that selects or uploads.
	{
		method: "GET",
		from: "/metadata/:metadataId/images/options",
		to: (p) => ({ method: "GET", path: `/metadata/${enc(param(p, "metadataId"))}/image-candidates`, rawQuery: p.rawQuery }),
	},
	{
		method: "POST",
		from: "/metadata/:metadataId/images/select",
		to: (p) => ({
			method: "PUT",
			path: `/metadata/${enc(param(p, "metadataId"))}/images/${enc(String(bodyField(p.body, "type")))}`,
			body: { providerId: bodyField(p.body, "providerId"), url: bodyField(p.body, "url") },
		}),
	},
	{ method: "POST", from: "/metadata/:metadataId/images/upload", run: metadataImageUploadLegacy, readsBodyFromRequest: true },
	// Linking a provider is a provider link on the title.
	{
		method: "POST",
		from: "/metadata/:metadataId/providers",
		to: (p) => ({
			method: "POST",
			path: `/metadata/${enc(param(p, "metadataId"))}/provider-links`,
			rawQuery: p.rawQuery,
			passthrough: true,
		}),
	},
	// Track selection is a read-only field of the media-file preferences.
	{
		method: "GET",
		from: "/me/stream-prefs/:mediaFileId",
		to: (p) => ({ method: "GET", path: `/me/media-files/${enc(param(p, "mediaFileId"))}/preferences` }),
	},
	{
		method: "GET",
		from: "/me/series-preferences/:metadataId/subtitle-delay",
		to: (p) => ({ method: "GET", path: `/me/series/${enc(param(p, "metadataId"))}/preferences` }),
		reply: seriesDelayReply,
	},
	{
		method: "PUT",
		from: "/me/series-preferences/:metadataId/subtitle-delay",
		to: (p) => seriesDelayTarget(p, bodyField(p.body, "delayMs")),
		reply: seriesDelayReply,
	},
	{
		method: "DELETE",
		from: "/me/series-preferences/:metadataId/subtitle-delay",
		to: (p) => seriesDelayTarget(p, null),
		reply: seriesDelayReply,
	},
	// Smart and season downloads are scopes of one bulk-create.
	{
		method: "POST",
		from: "/downloads/seasons",
		to: (p) => ({ method: "POST", path: "/me/downloads/bulk-create", body: { ...(isRecord(p.body) ? p.body : {}), scope: "season" } }),
	},
	{ method: "POST", from: "/downloads/smart", to: (p) => smartTarget(p, false) },
	{
		method: "GET",
		from: "/downloads/smart/:metadataId/plan",
		to: (p) => ({
			method: "GET",
			path: "/me/downloads/plan",
			query: { ...queryRecord(p.query), metadataId: param(p, "metadataId") },
		}),
		reply: smartPlanReply,
	},
	{
		method: "GET",
		from: "/libraries/:libraryId/metadata-sidecars/assets",
		to: (p) => ({ method: "GET", path: `/libraries/${enc(param(p, "libraryId"))}/sidecar-assets` }),
		reply: arrayOfDataReply,
	},
	{ method: "POST", from: "/me/watchlist/toggle", run: toggleWatchlist },
	{
		method: "POST",
		from: "/metadata/:metadataId/refresh-images",
		run: refreshImagesLegacy,
		route: { rateLimit: routeLimit("metadata-refresh-images", 10) },
	},
	{
		method: "POST",
		from: "/metadata/bulk-refresh-images",
		run: bulkRefreshImagesLegacy,
		route: { rateLimit: routeLimit("metadata-bulk-refresh-images", 30) },
	},
];
