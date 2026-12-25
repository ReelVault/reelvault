import { afterAll, expect, test } from "bun:test";

import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";

import { anonymousAuthorizationFindings } from "./route-authorization.helper";
import { installSessionStub, listApiRoutes, prepareSecuritySuite } from "./security.helper";

/**
 * Second half of the anonymous authorization matrix. It lives in its own file so the
 * 400+ route sweep stays within the CI shard budget; the two parts partition the sorted
 * route table, so every route is still covered exactly once.
 */

prepareSecuritySuite();

const sessionStub = installSessionStub();
afterAll(() => sessionStub.restore());

test("every route rejects anonymous requests unless it is public on purpose (part 2)", async () => {
	invalidateSessionCache();
	const routes = listApiRoutes().filter((_, index) => index % 2 === 1);
	expect(await anonymousAuthorizationFindings(routes)).toEqual([]);
});
