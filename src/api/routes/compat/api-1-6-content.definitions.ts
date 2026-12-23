import { isRecord } from "@/utils/types/type.utils";

import {
	arrayOfDataReply,
	bodyField,
	closedSessionsReply,
	downloadsBulkTarget,
	enc,
	jsonOf,
	jsonResponse,
	moved,
	nextUpRewrites,
	notificationsQuery,
	param,
	type RequestParts,
	type Rewrite,
	stringField,
	successReply,
	watchedReply,
	watchStateTarget,
} from "./api-1-6.utils";

/**
 * A 1.6 client may send only the exact 0–10 `ratingValue`; it becomes the 0–2 bucket under the old
 * thresholds (<4 → 0, <7 → 1, else 2). An explicit `rating` wins when both are sent.
 */
function legacyRating(p: RequestParts): unknown {
	const rating = bodyField(p.body, "rating");
	if (rating !== undefined) return rating;

	const ratingValue = bodyField(p.body, "ratingValue");
	if (typeof ratingValue !== "number" || !Number.isFinite(ratingValue)) return rating;
	if (ratingValue < 4) return 0;
	if (ratingValue < 7) return 1;

	return 2;
}

/** 1.6 reported each bulk download as `{ id, ok, code? }`; 1.7 answers the bulk envelope with `status` per id. */
async function downloadsBulkReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const bulk = await jsonOf(response);
	const rows = Array.isArray(bulk.results) ? bulk.results : [];
	const results: unknown[] = [];

	for (const row of rows) {
		if (!isRecord(row)) continue;
		results.push({
			id: row.id,
			ok: row.status === "ok",
			...(typeof row.code === "string" ? { code: row.code } : {}),
		});
	}

	return jsonResponse({ results });
}

/** 1.6 answered the active scans as `{ data: [...] }`; 1.7 puts each scan on its library row (`null` when idle), so only the rows with one answer. */
async function scanProgressReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const page = await jsonOf(response);
	const rows = Array.isArray(page.data) ? page.data : [];
	const data: unknown[] = [];

	for (const row of rows) {
		if (isRecord(row) && isRecord(row.scan)) data.push(row.scan);
	}

	return jsonResponse({ data });
}

/** 1.6 answered every library's path health as `{ data: [...] }`; 1.7 puts each health on its library row, so answer the rows carrying one. */
async function libraryHealthReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const page = await jsonOf(response);
	const rows = Array.isArray(page.data) ? page.data : [];
	const data: unknown[] = [];

	for (const row of rows) {
		if (isRecord(row) && isRecord(row.health)) data.push(row.health);
	}

	return jsonResponse({ data });
}

/** The 1.6 routes of playback, title state, downloads, libraries, subtitles and playlists. */
export const CONTENT_REWRITES: readonly Rewrite[] = [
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
		to: (p) => ({ method: "PUT", path: `/me/playback-progress/${enc(param(p, "mediaFileId"))}`, passthrough: true }),
		reply: successReply,
	},
	{
		method: "DELETE",
		from: "/me/media-files/:mediaFileId/playback-progress",
		to: (p) => ({ method: "DELETE", path: `/me/playback-progress/${enc(param(p, "mediaFileId"))}`, rawQuery: p.rawQuery }),
		reply: successReply,
	},
	// Insights and the yearly recap left /me/watched-history.
	{
		method: "GET",
		from: "/me/watched-history/insights",
		// The 1.6 route answered from a private 10-second response cache; keep the same budget.
		route: { cache: { maxAge: 10, private: true }, deduplicate: true },
		to: (p) => ({ method: "GET", path: "/me/insights", rawQuery: p.rawQuery }),
	},
	{
		method: "GET",
		from: "/me/watched-history/wrapped",
		// The 1.6 route answered from a private 10-second response cache; keep the same budget.
		route: { cache: { maxAge: 10, private: true }, deduplicate: true },
		to: (p) => ({ method: "GET", path: "/me/wrapped", rawQuery: p.rawQuery }),
	},
	// Public configuration and catalog reads.
	{ method: "GET", from: "/setup/status", to: () => ({ method: "GET", path: "/setup" }) },
	{ method: "GET", from: "/catalog/filter-options", to: () => ({ method: "GET", path: "/metadata/filter-options" }) },
	{ method: "GET", from: "/discover/upcoming", to: (p) => ({ method: "GET", path: "/calendar", rawQuery: p.rawQuery }) },
	// Downloads are caller-owned.
	{ method: "GET", from: "/downloads", to: (p) => ({ method: "GET", path: "/me/downloads", rawQuery: p.rawQuery }) },
	{ method: "POST", from: "/downloads/prepare", to: () => ({ method: "POST", path: "/me/downloads", passthrough: true }) },
	// Title state of the caller.
	{
		method: "GET",
		from: "/metadata/:metadataId/progress",
		to: (p) => ({ method: "GET", path: `/me/series/${enc(param(p, "metadataId"))}/progress` }),
	},
	{
		method: "GET",
		from: "/me/watched-history/:historyId/watched",
		to: (p) => ({
			method: "GET",
			path: "/metadata",
			query: { metadataIds: param(p, "historyId"), include: "state", fields: "id", limit: "1" },
		}),
		reply: watchedReply,
	},
	{
		method: "POST",
		from: "/me/ratings",
		to: (p) => ({
			method: "PUT",
			path: `/me/ratings/${enc(stringField(p.body, "metadataId"))}`,
			body: { rating: legacyRating(p) },
		}),
	},
	{ method: "POST", from: "/me/watch-state/bulk", to: watchStateTarget },
	// The 1.6 watchlist is the 1.7 system default list; the add answers `{ success }` as it did.
	{
		method: "POST",
		from: "/me/watchlist",
		to: (p) => ({ method: "POST", path: "/me/playlists/default/items", body: { metadataId: stringField(p.body, "metadataId") } }),
		reply: successReply,
	},
	// Playlists are caller-owned, so they live under /me; the deletes and the reorder answered `{ success }`.
	{ method: "GET", from: "/playlists", to: (p) => ({ method: "GET", path: "/me/playlists", rawQuery: p.rawQuery }) },
	{ method: "POST", from: "/playlists", to: () => ({ method: "POST", path: "/me/playlists", passthrough: true }) },
	{
		method: "PATCH",
		from: "/playlists/:playlistId",
		to: (p) => ({ method: "PATCH", path: `/me/playlists/${enc(param(p, "playlistId"))}`, passthrough: true }),
	},
	{
		method: "DELETE",
		from: "/playlists/:playlistId",
		to: (p) => ({ method: "DELETE", path: `/me/playlists/${enc(param(p, "playlistId"))}` }),
		reply: successReply,
	},
	{
		method: "GET",
		from: "/playlists/:playlistId/items",
		to: (p) => ({ method: "GET", path: `/me/playlists/${enc(param(p, "playlistId"))}/items`, rawQuery: p.rawQuery }),
	},
	{
		method: "POST",
		from: "/playlists/:playlistId/items",
		to: (p) => ({ method: "POST", path: `/me/playlists/${enc(param(p, "playlistId"))}/items`, passthrough: true }),
	},
	{
		method: "DELETE",
		from: "/playlists/:playlistId/items/:itemId",
		to: (p) => ({ method: "DELETE", path: `/me/playlists/${enc(param(p, "playlistId"))}/items/${enc(param(p, "itemId"))}` }),
		reply: successReply,
	},
	{
		method: "PUT",
		from: "/playlists/:playlistId/items/order",
		to: (p) => ({ method: "PUT", path: `/me/playlists/${enc(param(p, "playlistId"))}/items/order`, passthrough: true }),
		reply: successReply,
	},
	// Downloads are caller-owned.
	{
		method: "PUT",
		from: "/downloads/:jobId/pin",
		to: (p) => ({ method: "PUT", path: `/me/downloads/${enc(param(p, "jobId"))}/pin`, passthrough: true }),
	},
	{
		method: "GET",
		from: "/downloads/auto-delete/preview",
		to: () => ({ method: "GET", path: "/me/downloads/auto-delete/preview" }),
	},
	{ method: "POST", from: "/downloads/bulk", to: downloadsBulkTarget, reply: downloadsBulkReply },
	// Libraries.
	{ method: "POST", from: "/libraries/scan", to: () => ({ method: "POST", path: "/libraries/bulk-scan", body: { all: true } }) },
	{
		method: "GET",
		from: "/libraries/scan-progress",
		to: () => ({ method: "GET", path: "/libraries", query: { include: "scan", limit: "500" } }),
		reply: scanProgressReply,
	},
	{
		method: "GET",
		from: "/libraries/health",
		to: () => ({ method: "GET", path: "/libraries", query: { include: "health", limit: "500" } }),
		reply: libraryHealthReply,
	},
	{
		method: "POST",
		from: "/libraries/:libraryId/scan/cancel",
		to: (p) => ({ method: "DELETE", path: `/libraries/${enc(param(p, "libraryId"))}/scan` }),
	},
	{
		method: "POST",
		from: "/libraries/:libraryId/image",
		to: (p) => ({ method: "PUT", path: `/libraries/${enc(param(p, "libraryId"))}/image`, raw: true }),
	},
	// One subtitles write: create, multipart upload or provider download.
	{ method: "POST", from: "/subtitles/upload", to: () => ({ method: "POST", path: "/subtitles", raw: true }) },
	{
		method: "POST",
		from: "/subtitles/providers/:providerId/download",
		to: (p) => ({
			method: "POST",
			path: "/subtitles",
			body: {
				mediaFileId: bodyField(p.body, "mediaFileId"),
				providerId: param(p, "providerId"),
				resultId: bodyField(p.body, "subtitleId"),
			},
		}),
	},
	// Subtitle providers got a top-level collection of their own.
	{ method: "GET", from: "/subtitles/providers", to: () => ({ method: "GET", path: "/subtitle-providers" }) },
	{
		method: "PATCH",
		from: "/subtitles/providers/:providerId",
		to: (p) => ({ method: "PATCH", path: `/subtitle-providers/${enc(param(p, "providerId"))}`, passthrough: true }),
	},
	// Series and title state of the caller.
	{
		method: "GET",
		from: "/metadata/:metadataId/episodes/:episodeId/neighbors",
		to: (p) => ({ method: "GET", path: `/episodes/${enc(param(p, "episodeId"))}/neighbors`, rawQuery: p.rawQuery }),
	},
	{
		method: "GET",
		from: "/metadata/:metadataId/up-next",
		to: (p) => ({ method: "GET", path: `/me/series/${enc(param(p, "metadataId"))}/up-next`, rawQuery: p.rawQuery }),
	},
	{
		method: "GET",
		from: "/metadata/:metadataId/history",
		to: (p) => ({ method: "GET", path: `/me/title-history/${enc(param(p, "metadataId"))}`, rawQuery: p.rawQuery }),
	},
	{
		method: "POST",
		from: "/metadata/:metadataId/history",
		to: (p) => ({ method: "POST", path: `/me/title-history/${enc(param(p, "metadataId"))}`, passthrough: true }),
		reply: successReply,
	},
	{
		method: "DELETE",
		from: "/metadata/:metadataId/history/:historyId",
		to: (p) => ({ method: "DELETE", path: `/me/watched-history/${enc(param(p, "historyId"))}` }),
		reply: successReply,
	},
	{
		method: "GET",
		from: "/me/playback-progress/:mediaFileId",
		to: (p) => ({ method: "GET", path: "/me/playback-progress", query: { metadataId: param(p, "mediaFileId") } }),
	},
	{
		method: "GET",
		from: "/notifications",
		// The 1.6 route answered from a private 10-second response cache; keep the same budget.
		route: { cache: { maxAge: 10, private: true }, deduplicate: true },
		to: (p) => ({ method: "GET", path: "/me/notifications", query: notificationsQuery(p.query) }),
		reply: arrayOfDataReply,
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
	// The provider reads are one list at the top-level path.
	moved("GET", "/providers/configurations", "/providers"),
	// The separate artwork refreshes folded into the refresh body's `images` scope.
	moved("POST", "/people/:personId/refresh-image", "/people/:personId/refresh", { body: () => ({ scope: "images" }) }),
	moved("POST", "/episodes/:episodeId/refresh-image", "/episodes/:episodeId/refresh", { body: () => ({ scope: "images" }) }),
];
