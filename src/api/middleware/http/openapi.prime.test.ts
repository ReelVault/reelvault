import { describe, expect, test } from "bun:test";

import { openapi } from "@elysiajs/openapi";
import { Elysia } from "elysia";

import { apiRouter } from "@/api/routes/api.routes";
import { serverConfig } from "@/config/server/server.config";
import { isRecord } from "@/utils/types/type.utils";

import { openApiDocumentation, openapiMiddleware, primeOpenApiSpec } from "./openapi.middleware";

const specUrl = `http://localhost${serverConfig.api.openapi.path}/json`;
const STRONG_ETAG_PATTERN = /^"[0-9a-f]{64}"$/;

/** The plugin's own spec handler: it returns the document and memoizes it on the plugin. */
function isSpecHandler(value: unknown): value is (context: unknown) => unknown {
	return typeof value === "function";
}

function specHandler(app: Elysia): (context: unknown) => unknown {
	for (const route of Object.values(app.routes)) {
		if (!isRecord(route)) continue;
		const { method, path, handler } = route;
		if (method === "GET" && path === `${serverConfig.api.openapi.path}/json` && isSpecHandler(handler)) return handler;
	}
	throw new Error("the app has no OpenAPI spec route");
}

/** Counts the plugin's route-table reads; a memoized document answers without one. */
function countGlobalRouteReads(app: Elysia): { reset(): void; reads(): number } {
	let reads = 0;
	Object.defineProperty(app, "getGlobalRoutes", {
		value: () => {
			reads++;
			return app.routes;
		},
	});

	return { reset: () => (reads = 0), reads: () => reads };
}

function mountedApp(): Elysia {
	const app: Elysia = new Elysia();
	app.use(openapiMiddleware);
	app.use(apiRouter);

	return app;
}

// Order matters within this file: the first case primes the module-level cache of
// this process, the second relies on that primed state to observe the plugin's memo.
describe("boot-primed OpenAPI document", () => {
	test("serves the document captured at boot and freezes it against routes registered later", async () => {
		const app = mountedApp();

		expect(primeOpenApiSpec(app)).toBe(true);
		app.get("/openapi-prime-probe", () => "probe");
		expect(primeOpenApiSpec(app)).toBe(true);

		const response = await app.handle(new Request(specUrl));
		const body = await response.text();

		expect(response.headers.get("ETag")).toMatch(STRONG_ETAG_PATTERN);
		expect(body.includes('"/v1/health/live"')).toBe(true);
		expect(body.includes('"operationId":"getHealthLive"')).toBe(true);
		expect(body.includes('"/openapi-prime-probe"')).toBe(false);
	});

	test("leaves the plugin's process-lifetime memo cold so the first request still generates once", () => {
		const app = mountedApp();
		const routeReads = countGlobalRouteReads(app);

		expect(primeOpenApiSpec(app)).toBe(true);

		routeReads.reset();
		specHandler(app)({});
		// Exactly one read proves the handler generated now: a memo primed at boot
		// would answer from the closure without reading the route table at all.
		expect(routeReads.reads()).toBe(1);
	});

	test("serves the plugin's own bytes, parameter descriptions included", async () => {
		const app = mountedApp();
		const pluginApp: Elysia = new Elysia();
		pluginApp.use(
			openapi({
				path: serverConfig.api.openapi.path,
				openapiVersion: "3.1.2",
				documentation: openApiDocumentation,
			}),
		);
		pluginApp.use(apiRouter);

		const served = await app.handle(new Request(specUrl));
		const pluginServed = await pluginApp.handle(new Request(specUrl));
		const servedText = await served.text();
		const pluginText = await pluginServed.text();
		const pluginParameter = '{"name":"providerId","in":"path","required":true,"schema":{"type":"string"}}';
		const describedParameter =
			'{"name":"providerId","in":"path","required":true,"schema":{"type":"string"},"description":"External provider identifier."}';

		expect(pluginText.includes(pluginParameter)).toBe(true);
		expect(pluginText.includes(describedParameter)).toBe(false);
		expect(pluginText.includes('"operationId":"loginAuthProvider"')).toBe(true);
		expect(servedText.includes(describedParameter)).toBe(true);
		expect(servedText.includes(pluginParameter)).toBe(false);
		expect(servedText.includes('"operationId":"loginAuthProvider"')).toBe(true);
	});
});
