import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { apiRouter } from "@/api/routes/api.routes";
import { createLegacyApiRoutes } from "@/api/routes/compat/api-1-6.routes";

/**
 * The route table as a contract: every path resolves to one handler, and every endpoint the
 * published SDK client calls exists. The SDK is read from its compiled client in node_modules — the
 * version the apps ship with.
 */

interface Route {
	method: string;
	path: string;
}

const HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
/** `this._get("/path", …)` in the compiled SDK resources; a template literal's `${…}` becomes a parameter. */
const SDK_CALL_REGEX = /this\._(get|post|put|patch|delete)\s*\(\s*([`'"])(.*?)\2/g;
const TEMPLATE_PARAM_REGEX = /\$\{[^}]+\}/g;

function isRoute(value: unknown): value is Route {
	if (typeof value !== "object" || value === null || !("method" in value) || !("path" in value)) return false;

	return typeof value.method === "string" && HTTP_METHODS.has(value.method) && typeof value.path === "string";
}

const routes: Route[] = Object.values(apiRouter.routes).filter((route) => isRoute(route));
/**
 * The 1.6 compatibility routes mounted beside the current router. An endpoint a released SDK
 * still calls may be answered there while its client migrates; the current router keeps its
 * own contract.
 */
const legacyRoutes: Route[] = Object.values(createLegacyApiRoutes(async () => new Response("unused", { status: 500 })).routes).filter(
	(route) => isRoute(route),
);

function segments(path: string): string[] {
	return path.split("/").filter(Boolean);
}

/** The same route shape, a parameter on either side matching any segment. */
function sameShape(left: string, right: string): boolean {
	const leftSegments = segments(left);
	const rightSegments = segments(right);
	if (leftSegments.length !== rightSegments.length) return false;

	return leftSegments.every((segment, index) => {
		const other = rightSegments[index] ?? "";

		return segment === other || segment.startsWith(":") || other.startsWith(":");
	});
}

/**
 * Two paths where only one can ever be reached: at the first segment where they differ, both hold a
 * parameter. A static segment against a parameter is fine — the router prefers the static one.
 */
function shadows(left: string, right: string): boolean {
	const leftSegments = segments(left);
	const rightSegments = segments(right);
	if (leftSegments.length !== rightSegments.length) return false;

	for (const [index, segment] of leftSegments.entries()) {
		const other = rightSegments[index] ?? "";
		if (segment !== other) return segment.startsWith(":") && other.startsWith(":");
	}

	return false;
}

function sdkEndpoints(): Route[] {
	const resources = join(dirname(Bun.resolveSync("@reelvault/sdk/client", import.meta.dir)), "resources");
	const endpoints: Route[] = [];
	const files: string[] = [];
	const pending = [resources];
	while (pending.length > 0) {
		const directory = pending.pop();
		if (directory === undefined) break;
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (entry.isDirectory()) pending.push(join(directory, entry.name));
			else if (entry.name.endsWith(".mjs")) files.push(join(directory, entry.name));
		}
	}
	for (const file of files) {
		for (const match of readFileSync(file, "utf8").matchAll(SDK_CALL_REGEX)) {
			const path = (match[3] ?? "").replaceAll(TEMPLATE_PARAM_REGEX, ":param");
			endpoints.push({ method: (match[1] ?? "").toUpperCase(), path: `/v1${path.startsWith("/") ? "" : "/"}${path}` });
		}
	}

	return endpoints;
}

describe("route table", () => {
	test("has no two routes of one method where a parameter hides the other", () => {
		const shadowed: string[] = [];
		for (const [index, route] of routes.entries()) {
			for (const other of routes.slice(index + 1)) {
				if (route.method === other.method && shadows(route.path, other.path))
					shadowed.push(`${route.method} ${route.path} vs ${other.path}`);
			}
		}

		expect(shadowed).toEqual([]);
	});

	test("serves every endpoint the published SDK client calls", () => {
		const endpoints = sdkEndpoints();
		const servedRoutes = [...routes, ...legacyRoutes];
		const missing = endpoints
			.filter((endpoint) => !servedRoutes.some((route) => route.method === endpoint.method && sameShape(route.path, endpoint.path)))
			.map((endpoint) => `${endpoint.method} ${endpoint.path}`);

		// The compiled SDK client makes 402 literal-path calls across 39 .mjs files under resources/
		// (admin/ included; a flat scan finds only 224). Reconciled from the old pin of 414 — the flat
		// SDK at c829143, recounted from source — as 61 removed and 49 added call sites, net -12:
		// moves and renames cancel (28/28: profile-policies, providers, collections, merge/split and
		// trickplay out of /admin; markers, provider-links, per-kind images, playback commands,
		// backups upload and subtitle upload/download renamed); the 7 watchlist calls became 8
		// default-playlist calls; 10 calls are still made but are no longer literal (2 health probes
		// via a path variable, playlist/segments/artifact via raw transport, 5 plugin-dispatch verbs
		// via a URL variable); refresh calls consolidated 7 -> 2; 8 reads were removed outright
		// (details-view, the playback view removed in SDK fcf62aa, the full admin user read, library
		// health and scan-progress, provider configurations, stream-prefs, and a duplicate admin
		// announcement create); 7 calls are new (auth begin/complete, metadata create, playback
		// by-id, notification types, continue-watching patch, single worker read); the two
		// watched-history bulk calls were one variable-path call at the old pin and are literal now
		// (+2, previously miscounted); a second literal copy of GET /libraries/:id adds 1, and the
		// download-plan read replaces one bulk-create copy (net 0). The number guards against a
		// vacuous scan: if the SDK source ever stops being parsed, this assertion fails.
		expect(endpoints.length).toBe(402);
		expect(missing).toEqual([]);
	});
});
