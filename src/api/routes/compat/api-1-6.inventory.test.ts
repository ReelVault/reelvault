import { expect, test } from "bun:test";
import { apiRouter } from "@/api/routes/api.routes";
import { ACCOUNT_REWRITES } from "./api-1-6-account.definitions";
import { ADMIN_REWRITES } from "./api-1-6-admin.definitions";
import { CONTENT_REWRITES } from "./api-1-6-content.definitions";
import { EXT_REWRITES } from "./api-1-6-ext.definitions";
import { ME_REWRITES } from "./api-1-6-me.definitions";
import { API_1_6_ROUTES } from "./api-1-6-routes.definitions";
import { SYSTEM_REWRITES } from "./api-1-6-system.definitions";
import { TITLE_REWRITES } from "./api-1-6-title.definitions";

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
for (const rewrite of [
	...ACCOUNT_REWRITES,
	...CONTENT_REWRITES,
	...TITLE_REWRITES,
	...ADMIN_REWRITES,
	...ME_REWRITES,
	...SYSTEM_REWRITES,
	...EXT_REWRITES,
]) {
	served.add(`${rewrite.method} ${shapeOf(rewrite.from)}`);
}
served.add("GET /bootstrap");
served.add("GET /metadata/:p/details-view");
served.add("GET /playback-sessions/view/:p");

test("the compat table answers the 1.6 library scan-progress and health reads the 1.7 includes replaced", () => {
	const compatServed = new Set<string>();
	for (const rewrite of [
		...ACCOUNT_REWRITES,
		...CONTENT_REWRITES,
		...TITLE_REWRITES,
		...ADMIN_REWRITES,
		...ME_REWRITES,
		...SYSTEM_REWRITES,
		...EXT_REWRITES,
	]) {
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
