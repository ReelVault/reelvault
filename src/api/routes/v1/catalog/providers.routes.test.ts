import { afterAll, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { providersRoutes } from "./providers.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(providersRoutes);
const { client } = useTestDatabase();

afterAll(() => clearRateLimitBuckets());

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true, role: "admin" });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
});

function orderRequest(): Request {
	return new Request("http://localhost/providers/order", {
		method: "PUT",
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1", "content-type": "application/json" },
		body: JSON.stringify({ providerIds: ["no-such-provider"] }),
	});
}

test("the provider order endpoint refuses ids that no installed plugin provides", async () => {
	stubSignedInSession("user-1", "admin");

	const response = await app.handle(orderRequest());

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "metadata.providers_unknown" });
});

test("the provider writes stay admin-only at the top-level path", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(orderRequest());

	expect(response.status).toBe(403);
});
