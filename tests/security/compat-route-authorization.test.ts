import { afterAll, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { API_1_6_ROUTES } from "@/api/routes/compat/api-1-6-routes.definitions";
import { createLegacyApiRoutes } from "@/api/routes/compat/api-1-6.routes";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";

import { hasBody, snippet } from "./route-authorization.helper";
import { installSessionStub, prepareSecuritySuite, type Role } from "./security.helper";

/**
 * The 1.6 compatibility routes live outside the `/v1` router table, so the route-table
 * authorization sweeps cannot see them. This suite mounts the production composition and
 * drives every legacy administrator path through it as an anonymous caller and as an
 * ordinary signed-in user.
 */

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

interface LegacyRoute {
	method: string;
	path: string;
	template: string;
}

const LEGACY_ADMIN_ROUTES: LegacyRoute[] = API_1_6_ROUTES.flatMap((key) => {
	const [method = "", template = ""] = key.split(" ");
	if (!template.startsWith("/admin/")) return [];
	// 1.6 `DELETE /admin/logs?fileId=` rewrites to the renamed log-file delete route; the parameter is required for the target to resolve.
	const suffix = method === "DELETE" && template === "/admin/logs" ? `?fileId=${PARAM_VALUE}` : "";

	return [{ method, template, path: `/v1${template.replaceAll(PARAM, PARAM_VALUE)}${suffix}` }];
});

/** Legacy admin-prefixed reads that 1.7 intentionally made user-readable (docs/migration-1.7.md; finding 02-F-26). */
const INTENTIONALLY_USER_READABLE: ReadonlySet<string> = new Set([
	"GET /admin/profile-policies",
	"GET /admin/profile-policies/ratings",
	"GET /admin/profile-policies/rules",
	"GET /admin/profile-policies/templates",
	"GET /admin/providers",
]);

async function sendLegacy(route: LegacyRoute, role?: Role): Promise<Response | "timeout"> {
	const headers: Record<string, string> = {};
	if (role) headers.cookie = `better-auth.session_token=${role}-token`;
	if (hasBody(route.method)) {
		headers["content-type"] = "application/json";
		headers["content-length"] = "2";
	}
	const sendPromise = app.handle(
		new Request(`http://localhost${route.path}`, {
			method: route.method,
			headers,
			body: hasBody(route.method) ? "{}" : null,
		}),
	);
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

test("the legacy 1.6 administrator route table is covered", () => {
	expect(LEGACY_ADMIN_ROUTES).toHaveLength(191);
});

test("legacy 1.6 administrator routes reject an ordinary signed-in user", async () => {
	const findings: string[] = [];

	for (const route of LEGACY_ADMIN_ROUTES) {
		if (INTENTIONALLY_USER_READABLE.has(`${route.method} ${route.template}`)) continue;
		const response = await sendLegacy(route, "user");
		if (response === "timeout") {
			findings.push(`${route.method} ${route.template} as user: timed out`);
			continue;
		}
		// Validation, or the active-profile guard on a gated account, may run before the admin guard; success never is.
		const refused = response.status === 403 || response.status === 401 || response.status === 400 || response.status === 429;
		if (!refused) findings.push(`${route.method} ${route.template} as user -> ${response.status} ${await snippet(response)}`);
	}

	expect(findings).toEqual([]);
});

test("legacy 1.6 administrator routes reject anonymous callers", async () => {
	const findings: string[] = [];

	for (const route of LEGACY_ADMIN_ROUTES) {
		const response = await sendLegacy(route);
		if (response === "timeout") {
			findings.push(`${route.method} ${route.template} anonymous: timed out`);
			continue;
		}
		const refused = response.status === 401 || response.status === 403 || response.status === 400 || response.status === 429;
		if (!refused) findings.push(`${route.method} ${route.template} anonymous -> ${response.status} ${await snippet(response)}`);
	}

	expect(findings).toEqual([]);
});
