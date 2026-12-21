import { expect, test } from "bun:test";

import { apiRouter } from "@/api/routes/api.routes";

import { API_1_6_REWRITES, API_1_6_ROUTES } from "./api-1-6-routes.definitions";

const PARAM = /:\w+/g;
const VERSION_PREFIX = /^\/v1/;
const TRAILING_SLASH = /\/$/;

function shapeOf(path: string): string {
	return path.replaceAll(PARAM, ":p").replace(VERSION_PREFIX, "").replace(TRAILING_SLASH, "");
}

const served = new Set<string>();
for (const route of Object.values(apiRouter.routes)) {
	if (
		typeof route === "object" &&
		route !== null &&
		"method" in route &&
		"path" in route &&
		typeof route.method === "string" &&
		typeof route.path === "string"
	) {
		served.add(`${route.method} ${shapeOf(route.path)}`);
	}
}
for (const rewrite of API_1_6_REWRITES) {
	served.add(`${rewrite.method} ${shapeOf(rewrite.from)}`);
}

test("the compat table answers the 1.6 library scan-progress and health reads the 1.7 includes replaced", () => {
	const compatServed = new Set<string>();
	for (const rewrite of API_1_6_REWRITES) {
		compatServed.add(`${rewrite.method} ${shapeOf(rewrite.from)}`);
	}

	expect([compatServed.has("GET /libraries/scan-progress"), compatServed.has("GET /libraries/health")]).toEqual([true, true]);
});

test("the 1.7 server still answers every route the 1.6.1 server answered", () => {
	const unanswered = API_1_6_ROUTES.filter((route) => {
		const [method = "", path = ""] = route.split(" ");

		return !served.has(`${method} ${path}`);
	});

	expect(unanswered).toEqual([]);
});

test("no compat rewrite carries the /v1 prefix its 1.6 path is relative to", () => {
	const prefixed = API_1_6_REWRITES.filter((rewrite) => rewrite.from.startsWith("/v1")).map((rewrite) => rewrite.from);

	expect(prefixed).toEqual([]);
});

test("every compat rewrite answers a route the 1.6.1 server answered", () => {
	const inventory = new Set(API_1_6_ROUTES);
	const orphans: string[] = [];
	for (const rewrite of API_1_6_REWRITES) {
		if (!inventory.has(`${rewrite.method} ${shapeOf(rewrite.from)}`)) {
			orphans.push(`${rewrite.method} ${rewrite.from}`);
		}
	}

	expect(orphans).toEqual([]);
});

test("no two compat rewrites answer the same 1.6 route", () => {
	const seen = new Set<string>();
	const duplicates: string[] = [];
	for (const rewrite of API_1_6_REWRITES) {
		const key = `${rewrite.method} ${shapeOf(rewrite.from)}`;
		if (seen.has(key)) {
			duplicates.push(key);
		} else {
			seen.add(key);
		}
	}

	expect(duplicates).toEqual([]);
});
