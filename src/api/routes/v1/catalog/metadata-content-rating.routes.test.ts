import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets, rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertMetadata } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRoutes } from "./metadata.routes";

const app = new Elysia({ prefix: "/v1" })
	.use(domainErrorsMiddleware)
	.use(rateLimitMiddleware)
	.use(responseCacheMiddleware)
	.use(metadataRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

beforeEach(() => {
	clearRateLimitBuckets();
	invalidateResponseBodies();
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	invalidateResponseBodies();
	clearRateLimitBuckets();
});

test("GET /v1/metadata projects contentRating from its own column, separate from status", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMetadata(client(), {
		id: "m-1",
		stableKey: "m-1",
		title: "Movie",
		type: "movie",
		releaseDate: "2020-01-01",
		contentRating: "PG-13",
		status: "Released",
	});

	const response = await app.handle(
		new Request("http://localhost/v1/metadata/m-1?fields=id,title,contentRating,status", {
			headers: { authorization: "Bearer test" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { id: string; contentRating: string; status: string };
	expect(body).toMatchObject({ id: "m-1", contentRating: "PG-13", status: "Released" });
});
