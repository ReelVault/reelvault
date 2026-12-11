import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { subtitlesRoutes } from "./subtitles.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(subtitlesRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

beforeEach(() => {
	clearRateLimitBuckets();
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

test("POST /subtitles answers 201 with the created subtitle", async () => {
	stubs.push(stubSignedInSession("user-1", "admin"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/subtitle-create.mkv", "meta-subtitle-create");

	const response = await app.handle(
		new Request("http://localhost/subtitles", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ mediaFileId, language: "pl", format: "subrip", streamIndex: 3 }),
		}),
	);

	expect(response.status).toBe(201);
	expect(await response.json()).toMatchObject({ mediaFileId, language: "pl", format: "subrip", type: "embedded", streamIndex: 3 });
});
