import { afterAll, beforeEach, expect, test } from "bun:test";

import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";

import { hasBody, routeKey, snippet, STREAMING_PATH } from "./route-authorization.helper";
import { installSessionStub, listAdminOnlyApiRoutes, listApiRoutes, prepareSecuritySuite, sendWithin } from "./security.helper";

/**
 * Authorization for a signed-in caller: an ordinary user must never reach an administrator
 * route, and an ordinary read route must never crash the server.
 */

prepareSecuritySuite();

const sessionStub = installSessionStub();
afterAll(() => sessionStub.restore());
beforeEach(() => invalidateSessionCache());

/**
 * Administrator-only routes registered outside `/v1/admin/`. Pinned so losing the `adminOnly`
 * macro on one of them fails the coverage check instead of silently dropping out of the sweep.
 */
const PRIVILEGED_ROUTES_OUTSIDE_ADMIN: readonly string[] = [
	"DELETE /v1/images/:imageId",
	"DELETE /v1/libraries/:libraryId",
	"DELETE /v1/libraries/:libraryId/icon",
	"DELETE /v1/libraries/:libraryId/image",
	"DELETE /v1/libraries/:libraryId/scan",
	"DELETE /v1/media-files/:mediaFileId",
	"DELETE /v1/media-files/:mediaFileId/markers",
	"DELETE /v1/media-files/:mediaFileId/trickplay",
	"DELETE /v1/metadata/:metadataId",
	"DELETE /v1/profile-policies/:id",
	"DELETE /v1/subtitles/:id",
	"GET /v1/libraries/:libraryId/sidecar-assets",
	"GET /v1/markers/",
	"GET /v1/markers/export",
	"PATCH /v1/collections/:collectionId",
	"PATCH /v1/libraries/:libraryId",
	"PATCH /v1/media-files/:mediaFileId",
	"PATCH /v1/metadata/:metadataId",
	"PATCH /v1/profile-policies/:id",
	"PATCH /v1/providers/:providerId",
	"PATCH /v1/subtitle-providers/:providerId",
	"PATCH /v1/subtitles/:id",
	"POST /v1/episodes/:episodeId/refresh",
	"POST /v1/episodes/bulk-refresh",
	"POST /v1/libraries/",
	"POST /v1/libraries/:libraryId/paths/:pathId/scan",
	"POST /v1/libraries/:libraryId/scan",
	"POST /v1/libraries/bulk-scan",
	"POST /v1/markers/import",
	"POST /v1/media-files/:mediaFileId/markers",
	"POST /v1/media-files/:mediaFileId/reassign",
	"POST /v1/media-files/:mediaFileId/refresh",
	"POST /v1/media-files/:mediaFileId/trickplay",
	"POST /v1/media-files/:mediaFileId/verify",
	"POST /v1/media-files/bulk-delete",
	"POST /v1/media-files/bulk-refresh",
	"POST /v1/metadata/",
	"POST /v1/metadata/:metadataId/merge",
	"POST /v1/metadata/:metadataId/provider-links",
	"POST /v1/metadata/:metadataId/refresh",
	"POST /v1/metadata/:metadataId/rematch",
	"POST /v1/metadata/:metadataId/split",
	"POST /v1/metadata/bulk-delete",
	"POST /v1/people/:personId/refresh",
	"POST /v1/people/bulk-refresh",
	"POST /v1/profile-policies/",
	"POST /v1/subtitles/",
	"POST /v1/subtitles/bulk-delete",
	"PUT /v1/collections/:collectionId/order",
	"PUT /v1/libraries/:libraryId/icon",
	"PUT /v1/libraries/:libraryId/image",
	"PUT /v1/libraries/order",
	"PUT /v1/metadata/:metadataId/images/:kind",
	"PUT /v1/providers/order",
];

test("the administrator-only routes outside /v1/admin match the pinned review list", () => {
	const detected = listAdminOnlyApiRoutes()
		.filter((route) => !route.template.startsWith("/v1/admin/"))
		.map(routeKey);

	expect(detected).toEqual([...PRIVILEGED_ROUTES_OUTSIDE_ADMIN].toSorted());
});

test("administrator routes reject an ordinary signed-in user", async () => {
	const findings: string[] = [];
	const adminRoutes = listApiRoutes().filter((route) => route.template.startsWith("/v1/admin/"));

	for (const route of adminRoutes) {
		const response = await sendWithin(5000, route.method, route.path, { role: "user", ...(hasBody(route.method) ? { body: {} } : {}) });
		if (response === "timeout") {
			findings.push(`${routeKey(route)} as user: timed out`);
			continue;
		}
		// Validation runs before the admin guard, so a body-validation 400 is also a refusal; success never is.
		const refused = response.status === 403 || response.status === 400 || response.status === 429;
		if (!refused) findings.push(`${routeKey(route)} as user -> ${response.status} ${await snippet(response)}`);
	}

	expect(findings).toEqual([]);
});

test("administrator-only routes outside /v1/admin reject an ordinary signed-in user", async () => {
	const findings: string[] = [];
	const routes = listApiRoutes().filter((route) => PRIVILEGED_ROUTES_OUTSIDE_ADMIN.includes(routeKey(route)));
	expect(routes.map(routeKey)).toEqual([...PRIVILEGED_ROUTES_OUTSIDE_ADMIN].toSorted());

	for (const route of routes) {
		const response = await sendWithin(5000, route.method, route.path, { role: "user", ...(hasBody(route.method) ? { body: {} } : {}) });
		if (response === "timeout") {
			findings.push(`${routeKey(route)} as user: timed out`);
			continue;
		}
		// Validation runs before the admin guard, so a body-validation 400 is also a refusal; success never is.
		const refused = response.status === 403 || response.status === 400 || response.status === 429;
		if (!refused) findings.push(`${routeKey(route)} as user -> ${response.status} ${await snippet(response)}`);
	}

	expect(findings).toEqual([]);
});

test("ordinary read routes never crash for a signed-in user", async () => {
	const findings: string[] = [];
	const readRoutes = listApiRoutes().filter((route) => route.method === "GET" && !route.template.startsWith("/v1/admin/"));

	for (const route of readRoutes) {
		const response = await sendWithin(STREAMING_PATH.test(route.path) ? 1500 : 5000, route.method, route.path, { role: "user" });
		if (response === "timeout") {
			if (!STREAMING_PATH.test(route.path)) findings.push(`${routeKey(route)} as user: timed out`);
			continue;
		}
		// The health routes answer 503 by design while a subsystem is down; that is a report, not a crash.
		const reportedHealth = route.template.startsWith("/v1/health") && response.status === 503;
		if (response.status >= 500 && !reportedHealth)
			findings.push(`${routeKey(route)} as user -> ${response.status} ${await snippet(response)}`);
	}

	expect(findings).toEqual([]);
});
