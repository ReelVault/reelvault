import { isRecord } from "@/utils/types/type.utils";
import {
	type Composed,
	type Dispatch,
	enc,
	jsonOf,
	jsonResponse,
	moved,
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

/** 1.6 added and removed watchlist titles in one request; 1.7 has one bulk route for each direction. */
const bulkWatchlist: Composed = {
	method: "POST",
	from: "/me/watchlist/bulk",
	run: async (request, parts, dispatch: Dispatch) => {
		let added = 0;
		let removed = 0;
		for (const [key, path] of [
			["add", "/me/watchlist/bulk-create"],
			["remove", "/me/watchlist/bulk-delete"],
		] as const) {
			const metadataIds = idsOf(parts.body, key);
			if (metadataIds.length === 0) continue;
			const answer = await dispatch(
				targetRequest(request, { method: "POST", path, body: { metadataIds } }, new ArrayBuffer(0), { parseAnswer: true }),
			);
			if (!answer.ok) return answer;
			const result = await jsonOf(answer);
			if (key === "add") added = Number(result.added ?? metadataIds.length);
			else removed = Number(result.removed ?? metadataIds.length);
		}

		return jsonResponse({ success: true, added, removed });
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

				return dispatch(targetRequest(request, { method: "GET", path: entry.path, query }, new ArrayBuffer(0), { parseAnswer: true }));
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
	discoverIndex,
];
