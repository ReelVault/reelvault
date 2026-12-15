import { expect, test } from "bun:test";
import { apiRouter } from "@/api/routes/api.routes";
import type { RequestParts } from "./api-1-6.utils";
import { API_1_6_REWRITES } from "./api-1-6-routes.definitions";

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
