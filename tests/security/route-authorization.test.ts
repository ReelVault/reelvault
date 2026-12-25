import { afterAll, beforeEach, expect, test } from "bun:test";

import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";

import { anonymousAuthorizationFindings, PUBLIC_ROUTES, routeKey } from "./route-authorization.helper";
import { installSessionStub, listApiRoutes, prepareSecuritySuite } from "./security.helper";

/**
 * Anonymous authorization over every registered `/v1` route. The route table is
 * read from the router itself, so a route added later is covered without touching
 * this file. The public list below is the only exception and each entry says why.
 */

prepareSecuritySuite();

const sessionStub = installSessionStub();
afterAll(() => sessionStub.restore());
beforeEach(() => invalidateSessionCache());

test("every pinned public route still exists in the router", () => {
	const routes = new Set(listApiRoutes().map(routeKey));
	const stale = Object.keys(PUBLIC_ROUTES).filter((key) => !routes.has(key));

	expect(stale).toEqual([]);
});

test("every route rejects anonymous requests unless it is public on purpose (part 1)", async () => {
	const routes = listApiRoutes().filter((_, index) => index % 2 === 0);
	expect(await anonymousAuthorizationFindings(routes)).toEqual([]);
});
