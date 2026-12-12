import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { lookupRoutes } from "./lookup.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(lookupRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];
const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };

beforeEach(async () => {
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	stubs.push(stubSignedInSession("user-1"));
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

function get(path: string) {
	return app.handle(new Request(`http://localhost${path}`, { headers }));
}

test("metadata lookup refuses a query without a media type", async () => {
	const response = await get("/lookup/metadata?q=Alien");

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
});

test("metadata lookup refuses a release year outside the supported range", async () => {
	const response = await get("/lookup/metadata?type=movie&q=Alien&year=1500");

	expect(response.status).toBe(400);
});

test("subtitle lookup refuses a request without a media file", async () => {
	const response = await get("/lookup/subtitles?language=en");

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
});

test("subtitle lookup reports an unknown media file with the not-found code", async () => {
	const response = await get("/lookup/subtitles?mediaFileId=missing-file&language=en,pl");

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "plugin.subtitle.media_not_found" });
});
