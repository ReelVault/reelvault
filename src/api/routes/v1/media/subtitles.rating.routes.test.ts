import { afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertProfiles, insertSubtitles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { subtitlesRoutes } from "./subtitles.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(subtitlesRoutes);
const { client } = useTestDatabase();
const profileIds = ["profile-kids", "profile-adult"];
const stubs: MethodStub[] = [];

function get(path: string, profileId: string): Promise<Response> {
	return app.handle(new Request(`http://localhost${path}`, { headers: { authorization: "Bearer test", "x-profile-id": profileId } }));
}

beforeEach(async () => {
	clearRateLimitBuckets();
	invalidateResponseBodies();
	for (const id of profileIds) profilesRepository.invalidateCached(id);
	stubs.push(stubSignedInSession("user-1"));
	await insertUsers(client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await insertProfilePolicies(client(), {
		id: "policy-pg",
		name: "Up to PG",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	});
	await insertProfiles(client(), [
		{ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-pg" },
		{ id: "profile-adult", userId: "user-1", name: "Adult" },
	]);
	const fileR = await insertMovieMediaFile(client(), "/media/adult.mkv", "movie-r");
	const fileG = await insertMovieMediaFile(client(), "/media/kids.mkv", "movie-g");
	await client().update(schema.metadata).set({ contentRating: "R", title: "Rated Thriller" }).where(eq(schema.metadata.id, "movie-r"));
	await client().update(schema.metadata).set({ contentRating: "G", title: "Rated Cartoon" }).where(eq(schema.metadata.id, "movie-g"));
	await insertSubtitles(client(), [
		{ id: "sub-r", mediaFileId: fileR, language: "eng", format: "vtt", type: "external", filePath: "/subs/r.eng.vtt" },
		{ id: "sub-g-eng", mediaFileId: fileG, language: "eng", format: "vtt", type: "external", filePath: "/subs/g.eng.vtt" },
		{ id: "sub-g-pol", mediaFileId: fileG, language: "pol", format: "vtt", type: "external", filePath: "/subs/g.pol.vtt" },
	]);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	for (const id of profileIds) profilesRepository.invalidateCached(id);
	invalidateResponseBodies();
});

test("the subtitle list of a restricted profile leaves out subtitles of titles above its ceiling", async () => {
	const kids = (await (await get("/subtitles", "profile-kids")).json()) as { data: Array<{ id: string }> };
	const adult = (await (await get("/subtitles", "profile-adult")).json()) as { data: Array<{ id: string }> };

	expect(kids.data.map((subtitle) => subtitle.id).toSorted()).toEqual(["sub-g-eng", "sub-g-pol"]);
	expect(adult.data.map((subtitle) => subtitle.id).toSorted()).toEqual(["sub-g-eng", "sub-g-pol", "sub-r"]);
});

test("the page size and the total of a restricted profile count only the subtitles it may see", async () => {
	const firstPage = (await (await get("/subtitles?limit=1&page=1", "profile-kids")).json()) as {
		data: Array<{ id: string }>;
		total: number;
	};
	const secondPage = (await (await get("/subtitles?limit=1&page=2", "profile-kids")).json()) as {
		data: Array<{ id: string }>;
		total: number;
	};

	expect(firstPage.data).toHaveLength(1);
	expect(firstPage.total).toBe(2);
	expect([...firstPage.data, ...secondPage.data].map((subtitle) => subtitle.id).toSorted()).toEqual(["sub-g-eng", "sub-g-pol"]);
});
