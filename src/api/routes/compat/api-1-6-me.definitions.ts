import { systemSettingsStore } from "@/config/system-settings.store";
import { isRecord } from "@/utils/types/type.utils";

import {
	type Composed,
	type Dispatch,
	enc,
	jsonOf,
	jsonResponse,
	moved,
	NO_BYTES,
	param,
	type RequestParts,
	type Rewrite,
	targetRequest,
} from "./api-1-6.utils";

/** 1.6 answered a series' specials as `{ metadataId, specialsPolicy, specialsCount }`; 1.7 puts them in the series preferences. */
async function specialsReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const preferences = await jsonOf(response);

	return jsonResponse({
		metadataId: preferences.metadataId,
		specialsPolicy: preferences.specialsPolicy,
		specialsCount: preferences.specialsCount,
	});
}

/** 1.6 answered a series' episode order on its own route; 1.7 nests it in the series preferences. */
async function orderReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const preferences = await jsonOf(response);

	return jsonResponse(preferences.order);
}

function seriesPath(parts: RequestParts): string {
	return `/me/series/${enc(param(parts, "metadataId"))}/preferences`;
}

function idsOf(body: unknown, key: string): string[] {
	if (!isRecord(body)) return [];
	const value = body[key];

	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** 1.6 added and removed watchlist titles in one request; the default list has one bulk route for each direction. */
const bulkWatchlist: Composed = {
	method: "POST",
	from: "/me/watchlist/bulk",
	run: async (request, parts, dispatch: Dispatch) => {
		let added = 0;
		let removed = 0;
		for (const [key, path] of [
			["add", "/me/playlists/default/items/bulk-create"],
			["remove", "/me/playlists/default/items/bulk-delete"],
		] as const) {
			const metadataIds = idsOf(parts.body, key);
			if (metadataIds.length === 0) continue;
			const answer = await dispatch(
				targetRequest(request, { method: "POST", path, body: { metadataIds } }, NO_BYTES, { parseAnswer: true }),
			);
			if (!answer.ok) return answer;
			const result = await jsonOf(answer);
			if (key === "add") added = Number(result.added ?? metadataIds.length);
			else removed = Number(result.removed ?? metadataIds.length);
		}

		return jsonResponse({ success: true, added, removed });
	},
};

/** 1.6 answered a watchlist membership check as `{ inWatchlist }`; the default list answers `{ inDefaultList }`. */
async function watchlistStatusReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const body = await jsonOf(response);

	return jsonResponse({ inWatchlist: body.inDefaultList === true });
}

/** 1.6 answered a watchlist removal as `{ success, removed }`; the default list answers 204. */
function watchlistRemovedReply(response: Response): Response {
	if (!response.ok) return response;

	return jsonResponse({ success: true, removed: true });
}

interface LegacyDefaultItem {
	id: string;
	metadataId: string;
	addedAt: string;
	metadata?: Record<string, unknown> | undefined;
}

function positiveInt(raw: string | null, fallback: number): number {
	const parsed = raw === null ? Number.NaN : Number.parseInt(raw, 10);

	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** The sort key of one legacy row: its save time, or a card field when the client sorted by the title. */
function legacySortKey(item: LegacyDefaultItem, sortBy: string): string {
	const metadata = item.metadata;
	switch (sortBy) {
		case "title":
			return typeof metadata?.title === "string" ? metadata.title.toLowerCase() : "";
		case "year":
			return typeof metadata?.releaseDate === "string" ? metadata.releaseDate.slice(0, 4) : "";
		case "releaseDate":
			return typeof metadata?.releaseDate === "string" ? metadata.releaseDate : "";
		default:
			return item.addedAt;
	}
}

function compareLegacyItems(left: LegacyDefaultItem, right: LegacyDefaultItem, sortBy: string, direction: 1 | -1): number {
	const a = legacySortKey(left, sortBy);
	const b = legacySortKey(right, sortBy);
	if (a !== b) return (a < b ? -1 : 1) * direction;
	// Same-second saves tie on the stamp; the later-saved (larger id) leads in the default direction.
	if (left.id !== right.id) return (left.id < right.id ? -1 : 1) * direction;

	return 0;
}

function toLegacyDefaultItem(row: unknown): LegacyDefaultItem | undefined {
	if (!isRecord(row)) return undefined;
	const metadata = isRecord(row.metadata) ? row.metadata : undefined;

	return {
		id: typeof row.id === "string" ? row.id : "",
		metadataId: typeof row.metadataId === "string" ? row.metadataId : "",
		addedAt: typeof row.addedAt === "string" ? row.addedAt : "",
		...(metadata === undefined ? {} : { metadata }),
	};
}

/** Reads every filtered item of the default list, one internal page at a time; a failed page answers as-is. */
async function fetchLegacyDefaultItems(
	request: Request,
	dispatch: Dispatch,
	query: Record<string, string>,
): Promise<{ items: LegacyDefaultItem[]; total: number; counts: unknown } | Response> {
	const items: LegacyDefaultItem[] = [];
	let total = 0;
	let counts: unknown;
	for (let page = 1; ; page += 1) {
		const answer = await dispatch(
			targetRequest(
				request,
				{ method: "GET", path: "/me/playlists/default/items", query: { ...query, page: String(page), limit: "500" } },
				NO_BYTES,
				{
					parseAnswer: true,
				},
			),
		);
		if (!answer.ok) return answer;
		const body = await jsonOf(answer);
		if (page === 1) {
			total = typeof body.total === "number" ? body.total : 0;
			counts = body.counts;
		}
		const data = Array.isArray(body.data) ? body.data : [];
		for (const row of data) {
			const item = toLegacyDefaultItem(row);
			if (item !== undefined) items.push(item);
		}
		if (data.length === 0 || items.length >= total) break;
	}

	return { items, total, counts };
}

/** The active profile's id, for the `profileId` stamp of a legacy watchlist row. */
async function activeProfileId(request: Request, dispatch: Dispatch): Promise<string> {
	const answer = await dispatch(targetRequest(request, { method: "GET", path: "/me" }, NO_BYTES, { parseAnswer: true }));
	if (!answer.ok) return "";
	const session = await jsonOf(answer);

	return isRecord(session.profile) && typeof session.profile.id === "string" ? session.profile.id : "";
}

function toLegacyWatchlistRow(
	item: LegacyDefaultItem,
	profileId: string,
	hydrate: boolean,
	fields: string | null,
): Record<string, unknown> | undefined {
	if (hydrate && item.metadata === undefined) return undefined;
	const row: Record<string, unknown> = {
		id: item.id,
		profileId,
		metadataId: item.metadataId,
		createdAt: item.addedAt,
		updatedAt: item.addedAt,
	};
	if (hydrate) row.metadata = item.metadata;
	if (hydrate || !fields) return row;

	const projected: Record<string, unknown> = {};
	for (const key of fields.split(",")) {
		const name = key.trim();
		if (name in row) projected[name] = row[name];
	}

	return projected;
}

/**
 * 1.6 read the watchlist as one page of `{ id, profileId, metadataId, createdAt, updatedAt }` rows, newest first,
 * with optional embedded cards (`hydrate`). The default list's items carry `addedAt` instead of the two stamps and
 * page in playlist order, so the legacy page is assembled here: every item is read (the filters still narrow
 * server-side), sorted the 1.6 way, then cut to the requested page.
 */
const watchlistList: Composed = {
	method: "GET",
	from: "/me/watchlist",
	// The 1.6 route answered from a private 10-second response cache; keep the same budget.
	route: { cache: { maxAge: 10, private: true }, deduplicate: true },
	run: async (request, parts, dispatch: Dispatch) => {
		const hydrate = parts.query.get("hydrate") === "true";
		const fields = parts.query.get("fields");
		const query: Record<string, string> = {};
		for (const key of ["q", "type", "libraryIds", "genreIds", "yearFrom", "yearTo", "watched"]) {
			const value = parts.query.get(key);
			if (value !== null) query[key] = value;
		}
		if (hydrate) {
			query.include = "metadata";
			if (fields) query.fields = fields;
		}

		const sortBy = parts.query.get("sortBy") ?? "createdAt";
		const direction: 1 | -1 = parts.query.get("sortOrder") === "asc" ? 1 : -1;
		const pageNumber = positiveInt(parts.query.get("page"), 1);
		const limit = positiveInt(parts.query.get("limit"), systemSettingsStore.get("api.pagination.defaultLimit"));
		// title/year/releaseDate read the metadata card; every other key falls back to the save time,
		// which the server can order by, so only the requested page travels instead of the whole list.
		const serverSort = sortBy !== "title" && sortBy !== "year" && sortBy !== "releaseDate";
		let pageItems: LegacyDefaultItem[];
		let total: number;
		let counts: unknown;
		if (serverSort) {
			const answer = await dispatch(
				targetRequest(
					request,
					{
						method: "GET",
						path: "/me/playlists/default/items",
						query: {
							...query,
							page: String(pageNumber),
							limit: String(limit),
							sortBy: "addedAt",
							sortOrder: direction === 1 ? "asc" : "desc",
						},
					},
					NO_BYTES,
					{ parseAnswer: true },
				),
			);
			if (!answer.ok) return answer;
			const body = await jsonOf(answer);
			total = typeof body.total === "number" ? body.total : 0;
			counts = body.counts;
			const data = Array.isArray(body.data) ? body.data : [];
			pageItems = data.map((row) => toLegacyDefaultItem(row)).filter((item): item is LegacyDefaultItem => item !== undefined);
		} else {
			const fetched = await fetchLegacyDefaultItems(request, dispatch, query);
			if (fetched instanceof Response) return fetched;
			total = fetched.total;
			counts = fetched.counts;
			fetched.items.sort((left, right) => compareLegacyItems(left, right, sortBy, direction));
			pageItems = fetched.items.slice((pageNumber - 1) * limit, pageNumber * limit);
		}
		let profileId = "";
		if (pageItems.length > 0) profileId = await activeProfileId(request, dispatch);

		const data: Array<Record<string, unknown>> = [];
		for (const item of pageItems) {
			const row = toLegacyWatchlistRow(item, profileId, hydrate, fields);
			if (row !== undefined) data.push(row);
		}

		const totalPages = total > 0 ? Math.ceil(total / limit) : 0;

		return jsonResponse({ page: pageNumber, limit, total, totalPages, hasMore: pageNumber < totalPages, data, counts });
	},
};

type DiscoverQuery = Record<string, string>;

/** The 1.6 discover sections and the 1.7 list each one is read from. */
const DISCOVER_SECTIONS: ReadonlyArray<{ section: string; path: string; type?: string; reasons?: boolean }> = [
	{ section: "recentlyAddedMovies", path: "/discover/recently-added", type: "movie" },
	{ section: "recentlyAddedShows", path: "/discover/recently-added", type: "tv_show" },
	{ section: "recommendations", path: "/discover/recommendations", reasons: true },
	{ section: "recommendedMovies", path: "/discover/recommendations", type: "movie" },
	{ section: "recommendedShows", path: "/discover/recommendations", type: "tv_show" },
	{ section: "trending", path: "/discover/trending" },
];

/** 1.6 answered the whole discover page in one `GET /discover`; 1.7 reads each section from its own list. */
const discoverIndex: Composed = {
	method: "GET",
	from: "/discover",
	// The 1.6 route answered from a private 60-second response cache; keep the same budget.
	route: { cache: { maxAge: 60, private: true }, deduplicate: true },
	run: async (request, parts, dispatch: Dispatch) => {
		const wanted = parts.query.get("sections")?.split(",").filter(Boolean);
		const common: DiscoverQuery = {};
		for (const key of ["limit", "fields"]) {
			const value = parts.query.get(key);
			if (value !== null) common[key] = value;
		}
		const sections = DISCOVER_SECTIONS.filter((entry) => !wanted || wanted.includes(entry.section));
		const answers = await Promise.all(
			sections.map((entry) => {
				const query: DiscoverQuery = { ...common };
				if (entry.type) query.type = entry.type;
				if (entry.reasons) query.include = "reasons";

				return dispatch(targetRequest(request, { method: "GET", path: entry.path, query }, NO_BYTES, { parseAnswer: true }));
			}),
		);
		const failed = answers.find((answer) => !answer.ok);
		if (failed) return failed;

		const body: Record<string, unknown> = {};
		for (const [index, answer] of answers.entries()) {
			const entry = sections[index];
			if (!entry) continue;
			const list = await jsonOf(answer);
			body[entry.section] = Array.isArray(list.data) ? list.data : [];
			if (entry.reasons) body.recommendationReasons = Array.isArray(list.reasons) ? list.reasons : [];
		}

		return jsonResponse(body);
	},
};

/** The 1.6 routes of profiles, preferences, notifications, series and sign-in that 1.7 moved or renamed. */
export const ME_REWRITES: ReadonlyArray<Rewrite | Composed> = [
	moved("GET", "/profiles", "/me/profiles"),
	moved("GET", "/profiles/:profileId", "/me/profiles/:profileId"),
	moved("GET", "/profiles/preferences/defaults", "/preferences/defaults"),
	moved("GET", "/capabilities", "/server/capabilities"),
	moved("GET", "/notifications/devices", "/me/push-devices"),
	moved("GET", "/auth/plugin-providers", "/auth/providers"),
	moved("POST", "/auth/plugin/:providerId/login", "/auth/providers/:providerId/login"),
	{ method: "GET", from: "/me/series-preferences/:metadataId", to: (p) => ({ method: "GET", path: seriesPath(p) }), reply: specialsReply },
	{
		method: "PUT",
		from: "/me/series-preferences/:metadataId",
		to: (p) => ({ method: "PATCH", path: seriesPath(p), body: { specialsPolicy: isRecord(p.body) ? p.body.policy : undefined } }),
		reply: specialsReply,
	},
	{
		method: "GET",
		from: "/me/series-preferences/:metadataId/order",
		to: (p) => ({ method: "GET", path: seriesPath(p) }),
		reply: orderReply,
	},
	{
		method: "PUT",
		from: "/me/series-preferences/:metadataId/order",
		to: (p) => ({ method: "PATCH", path: seriesPath(p), body: { order: p.body } }),
		reply: (response) => orderReply(response),
	},
	moved("GET", "/me/history/export", "/me/watched-history/export"),
	moved("GET", "/playback-sessions/mine", "/me/playback-sessions"),
	moved("POST", "/playback-sessions/:sessionId/cast-url", "/playback-sessions/:sessionId/cast-links"),
	moved("POST", "/events/playback-sessions/:sessionId/command", "/playback-sessions/:sessionId/commands"),
	moved("POST", "/auth/plugin/:providerId/begin", "/auth/providers/:providerId/begin"),
	moved("POST", "/auth/plugin/:providerId/complete", "/auth/providers/:providerId/complete"),
	moved("GET", "/downloads/:jobId/status", "/me/downloads/:jobId"),
	moved("GET", "/downloads/:jobId/file", "/me/downloads/:jobId/file"),
	moved("POST", "/downloads/:jobId/cancel", "/me/downloads/:jobId/cancel"),
	moved("POST", "/downloads/:jobId/retry", "/me/downloads/:jobId/retry"),
	moved("DELETE", "/downloads/:jobId", "/me/downloads/:jobId"),
	bulkWatchlist,
	// The 1.6 watchlist routes read and write the 1.7 system default list, in the 1.6 shapes.
	watchlistList,
	{ method: "DELETE", from: "/me/watchlist", to: () => ({ method: "DELETE", path: "/me/playlists/default/items" }) },
	{
		method: "GET",
		from: "/me/watchlist/:metadataId",
		to: (p) => ({ method: "GET", path: `/me/playlists/default/items/${enc(param(p, "metadataId"))}` }),
		reply: watchlistStatusReply,
	},
	{
		method: "DELETE",
		from: "/me/watchlist/:metadataId",
		to: (p) => ({ method: "DELETE", path: `/me/playlists/default/items/${enc(param(p, "metadataId"))}` }),
		reply: watchlistRemovedReply,
	},
	discoverIndex,
];
