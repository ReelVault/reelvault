import { expect, test } from "bun:test";

import { apiRouter } from "@/api/routes/api.routes";

import { API_1_6_REWRITES } from "./api-1-6-routes.definitions";
import { lazyRequestParts, type RequestParts } from "./api-1-6.utils";

interface Route {
	method: string;
	path: string;
}

const routes: Route[] = Object.values(apiRouter.routes).flatMap((route) =>
	typeof route === "object" &&
	route !== null &&
	"method" in route &&
	"path" in route &&
	typeof route.method === "string" &&
	typeof route.path === "string"
		? [{ method: route.method, path: route.path }]
		: [],
);

function segments(path: string): string[] {
	return path.split("/").filter(Boolean);
}

/** The same route shape, a parameter on either side matching any segment and a trailing `*` any remainder. */
function sameShape(routePath: string, targetPath: string): boolean {
	const routeSegments = segments(routePath);
	const targetSegments = segments(targetPath);
	const wildcard = routeSegments.at(-1) === "*";
	if (wildcard ? targetSegments.length < routeSegments.length : targetSegments.length !== routeSegments.length) return false;

	return routeSegments.every((segment, index) => {
		const other = targetSegments[index] ?? "";

		return segment === "*" || segment === other || segment.startsWith(":") || other.startsWith(":");
	});
}

function existsInRouter(method: string, path: string): boolean {
	return routes.some((route) => route.method === method && sameShape(route.path, `/v1${path}`));
}

/** A request whose every path parameter is `x`, with and without the sign-in challenge cookie. */
function partsOf(cookie: string): RequestParts {
	return {
		params: new Proxy({}, { get: () => "x" }),
		query: new URLSearchParams({ fileId: "x" }),
		rawQuery: "fileId=x",
		body: { metadataId: "x" },
		cookie,
	};
}

const rewrites = API_1_6_REWRITES;

test("every 1.6 route that is rewritten lands on a route the 1.7 router has", () => {
	const missing: string[] = [];
	for (const rewrite of rewrites) {
		if (!("to" in rewrite)) continue;
		for (const cookie of ["", "better-auth.two_factor=x"]) {
			const target = rewrite.to(partsOf(cookie));
			if (!existsInRouter(target.method, target.path)) missing.push(`${rewrite.method} ${rewrite.from} -> ${target.method} ${target.path}`);
		}
	}

	expect([...new Set(missing)]).toEqual([]);
});

test("no 1.6 route is also a 1.7 route, so the legacy table never shadows the current API", () => {
	const shadowed = rewrites
		.filter((rewrite) =>
			routes.some(
				(route) =>
					route.method === rewrite.method && route.path.replaceAll(/:\w+/g, ":p") === `/v1${rewrite.from}`.replaceAll(/:\w+/g, ":p"),
			),
		)
		.map((rewrite) => `${rewrite.method} ${rewrite.from}`);

	expect(shadowed).toEqual([]);
});

/**
 * The explicit identity sites, plus one moved route for the shared default: literal, so a per-site
 * revert back to reading `parts.body` shows up as a row.
 */
const IDENTITY_BODY_ROUTES: readonly string[] = [
	"POST /auth/change-password",
	"POST /auth/two-factor/disable",
	"POST /auth/two-factor/enable",
	"POST /auth/two-factor/generate-backup-codes",
	"POST /auth/two-factor/verify-totp",
	"POST /downloads/prepare",
	"POST /downloads/:jobId/cancel",
	"PUT /me/media-files/:mediaFileId/playback-progress",
	"POST /metadata/:metadataId/history",
	"POST /metadata/:metadataId/providers",
	"POST /notifications/delete",
	"POST /notifications/devices",
	"POST /playlists",
	"PATCH /playlists/:playlistId",
	"POST /playlists/:playlistId/items",
	"PUT /playlists/:playlistId/items/order",
	"PUT /downloads/:jobId/pin",
	"POST /profiles",
	"PATCH /profiles/:profileId",
	"POST /profiles/switch",
	"PATCH /profiles/:profileId/preferences",
	"POST /profiles/:profileId/preferences/copy",
	"PATCH /subtitles/providers/:providerId",
];

test("identity body routes declare passthrough and never parse the caller's body", () => {
	const notPassthrough: string[] = [];
	const stillParsing: string[] = [];
	for (const route of IDENTITY_BODY_ROUTES) {
		const rewrite = rewrites.find((candidate) => "to" in candidate && `${candidate.method} ${candidate.from}` === route);
		if (rewrite === undefined || !("to" in rewrite)) throw new Error(`Expected a rewrite for ${route}`);
		const params = new Proxy({}, { get: () => "x" }) as Record<string, string>;
		const source = lazyRequestParts(params, "http://localhost/v1/x", "", new TextEncoder().encode('{"level":1}').buffer);
		const target = rewrite.to(source.parts);
		if (target.passthrough !== true) notPassthrough.push(route);
		if (source.parsedBody !== undefined) stillParsing.push(route);
	}

	expect(notPassthrough).toEqual([]);
	expect(stillParsing).toEqual([]);
});
