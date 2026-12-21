import { afterAll, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { API_1_6_ROUTES } from "@/api/routes/compat/api-1-6-routes.definitions";
import { createLegacyApiRoutes } from "@/api/routes/compat/api-1-6.routes";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";

import { hasBody, snippet } from "./route-authorization.helper";
import { installSessionStub, prepareSecuritySuite } from "./security.helper";

/** The 1.6 compatibility layer lives outside `apiRouter.routes`, so the malformed sweeps must mount it too. */
prepareSecuritySuite();

const sessionStub = installSessionStub();
afterAll(() => sessionStub.restore());
beforeEach(() => invalidateSessionCache());

const app = new Elysia()
	.use(domainErrorsMiddleware)
	.use(apiRouter)
	.use(createLegacyApiRoutes((request) => apiRouter.handle(request)));

const PARAM = /:p\b/g;
const PARAM_VALUE = "00000000-0000-4000-8000-000000000000";
const REFUSALS = new Set([400, 401, 403, 404, 405, 413, 422, 429]);

interface LegacyRoute {
	method: string;
	template: string;
	path: string;
}

const LEGACY_ROUTES: LegacyRoute[] = API_1_6_ROUTES.map((key) => {
	const [method = "", template = ""] = key.split(" ");
	const suffix = method === "DELETE" && template === "/admin/logs" ? `?fileId=${PARAM_VALUE}` : "";

	return { method, template, path: `/v1${template.replaceAll(PARAM, PARAM_VALUE)}${suffix}` };
});

async function sendLegacy(route: LegacyRoute, body: string | null, contentType: string, query = ""): Promise<Response | "timeout"> {
	const headers: Record<string, string> = { origin: "http://localhost" };
	if (body !== null) {
		headers["content-type"] = contentType;
		headers["content-length"] = String(Buffer.byteLength(body));
	}
	const sendPromise = app.handle(new Request(`http://localhost${route.path}${query}`, { method: route.method, headers, body }));
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), 5000);
	});
	try {
		return await Promise.race([sendPromise, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

test("legacy 1.6 routes survive malformed JSON bodies and hostile query strings", async () => {
	const findings: string[] = [];
	for (const route of LEGACY_ROUTES) {
		clearRateLimitBuckets();
		const response = hasBody(route.method)
			? await sendLegacy(route, '{"truncated":', "application/json")
			: await sendLegacy(route, null, "", "?q=%27%20OR%201%3D1%20--&limit=-1&sortBy=id%3B%20DROP%20TABLE%20metadata");
		if (response === "timeout") {
			findings.push(`${route.method} ${route.template}: timed out`);
			continue;
		}
		const refused = REFUSALS.has(response.status);
		const reportedHealth = route.template === "/health" && response.status === 503;
		if ((response.status >= 500 && !reportedHealth) || (!refused && response.status !== 200 && !reportedHealth)) {
			findings.push(`${route.method} ${route.template} -> ${response.status} ${await snippet(response)}`);
		}
	}

	expect(findings).toEqual([]);
});
