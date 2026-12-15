import { afterAll, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { markersRoutes } from "./markers.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(markersRoutes);
const { client } = useTestDatabase();

afterAll(() => clearRateLimitBuckets());

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true, role: "admin" });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
});

function markersRequest(path = "/markers"): Request {
	return new Request(`http://localhost${path}`, { headers: { authorization: "Bearer test", "x-profile-id": "profile-1" } });
}

test("the marker list refuses an unauthenticated request", async () => {
	const response = await app.handle(new Request("http://localhost/markers"));

	expect(response.status).toBe(401);
});

test("the marker list refuses a limit outside the 1–1000 bounds and accepts them", async () => {
	stubSignedInSession("user-1", "admin");

	for (const query of ["?limit=0", "?limit=1001"]) {
		const response = await app.handle(markersRequest(`/markers${query}`));

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
	}
	for (const query of ["?limit=1", "?limit=1000"]) {
		const response = await app.handle(markersRequest(`/markers${query}`));

		expect(response.status).toBe(200);
	}
});

test("an admin reads the marker page at the top-level path", async () => {
	stubSignedInSession("user-1", "admin");

	const response = await app.handle(markersRequest());
	const body = (await response.json()) as { data: unknown[]; total: number };

	expect(response.status).toBe(200);
	expect(body.data).toEqual([]);
	expect(body.total).toBe(0);
});
