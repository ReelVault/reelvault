// awaits: sequential-file — the session, profiles and progress are written before each request
import { afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import { insertPlaybackProgress, insertProfilePolicies, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

const { meRoutes: routes } = await import("./me.routes");
const app = new Elysia().use(domainErrorsMiddleware).use(routes);
const { client } = useTestDatabase();
const profileIds = ["profile-kids", "profile-adult", "profile-capped"];
const stubs: Array<{ restore(): void }> = [];
let fileGId = "";

async function read(profileId: string, query = ""): Promise<Array<{ metadata: { id: string } }>> {
	const response = await app.handle(
		new Request(`http://localhost/me/continue-watching${query}`, {
			headers: { authorization: "Bearer test", "x-profile-id": profileId },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ metadata: { id: string } }> };

	return body.data;
}

beforeEach(async () => {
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
		{ id: "profile-capped", userId: "user-1", name: "Capped", policyId: "policy-pg" },
	]);
	const fileR = await insertMovieMediaFile(client(), "/media/r.mkv", "movie-r");
	const fileG = await insertMovieMediaFile(client(), "/media/g.mkv", "movie-g");
	fileGId = fileG;
	await client().update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "movie-r"));
	await client().update(schema.metadata).set({ contentRating: "G" }).where(eq(schema.metadata.id, "movie-g"));
	for (const profileId of profileIds) {
		for (const { fileId, day } of [
			{ fileId: fileR, day: "02" },
			{ fileId: fileG, day: "01" },
		]) {
			await insertPlaybackProgress(client(), {
				profileId,
				mediaFileId: fileId,
				position: 400,
				duration: 1000,
				completed: false,
				audioStreamIndex: null,
				subtitleId: null,
				updatedAt: new Date(`2026-01-${day}T00:00:00Z`),
			});
		}
	}
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	systemSettingsStore.clearRuntimeValues();
	for (const id of profileIds) profilesRepository.invalidateCached(id);
	invalidateResponseBodies();
});

test("restricted profiles get no continue-watching card for an R-rated title", async () => {
	for (const profileId of ["profile-kids", "profile-capped"]) {
		expect((await read(profileId)).map((item) => item.metadata.id)).toEqual(["movie-g"]);
	}

	const adult = await read("profile-adult");

	expect(adult.map((item) => item.metadata.id).toSorted()).toEqual(["movie-g", "movie-r"]);
});

test("a small limit cannot be filled with an excluded title", async () => {
	const kids = await read("profile-kids", "?limit=1");
	const adult = await read("profile-adult", "?limit=1");

	expect(kids.map((item) => item.metadata.id)).toEqual(["movie-g"]);
	expect(adult.map((item) => item.metadata.id)).toEqual(["movie-r"]);
});

function requestFor(path: string, profileId: string): Request {
	return new Request(`http://localhost${path}`, {
		headers: { authorization: "Bearer test", "x-profile-id": profileId },
	});
}

test("playback progress refuses a title above the profile ceiling exactly like a missing title", async () => {
	const hidden = await app.handle(requestFor("/me/playback-progress?metadataId=movie-r", "profile-kids"));
	const missing = await app.handle(requestFor("/me/playback-progress?metadataId=movie-missing", "profile-kids"));

	expect(hidden.status).toBe(404);
	expect(missing.status).toBe(404);
	expect(await hidden.json()).toMatchObject({
		statusCode: 404,
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-r" },
	});
	expect(await missing.json()).toMatchObject({
		statusCode: 404,
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-missing" },
	});
});

test("playback suggestions refuse a title above the profile ceiling exactly like a missing title", async () => {
	const hidden = await app.handle(requestFor("/me/playback-suggestions/movie-r", "profile-kids"));
	const missing = await app.handle(requestFor("/me/playback-suggestions/movie-missing", "profile-kids"));

	expect(hidden.status).toBe(404);
	expect(missing.status).toBe(404);
	expect(await hidden.json()).toMatchObject({
		statusCode: 404,
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-r" },
	});
	expect(await missing.json()).toMatchObject({
		statusCode: 404,
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-missing" },
	});
});

test("batch playback suggestions omit a title above the profile ceiling and keep one inside it", async () => {
	const kids = await app.handle(requestFor("/me/playback-suggestions?metadataIds=movie-r,movie-g", "profile-kids"));
	const adult = await app.handle(requestFor("/me/playback-suggestions?metadataIds=movie-r,movie-g", "profile-adult"));

	expect(kids.status).toBe(200);
	expect(await kids.json()).toEqual({
		suggestions: [
			{ metadataId: "movie-r", suggestion: null },
			{ metadataId: "movie-g", suggestion: expect.objectContaining({ mediaFileId: fileGId }) },
		],
	});
	expect(adult.status).toBe(200);
	const adultBody = (await adult.json()) as { suggestions: Array<{ metadataId: string; suggestion: unknown }> };
	expect(adultBody.suggestions[0]).toEqual({
		metadataId: "movie-r",
		suggestion: expect.objectContaining({ mediaFileId: expect.any(String) }),
	});
	expect(adultBody.suggestions[1]).toEqual({ metadataId: "movie-g", suggestion: expect.objectContaining({ mediaFileId: fileGId }) });
});

test("a restricted profile reads playback progress and suggestions of a title inside its ceiling", async () => {
	const progress = await app.handle(requestFor("/me/playback-progress?metadataId=movie-g", "profile-kids"));
	const suggestion = await app.handle(requestFor("/me/playback-suggestions/movie-g", "profile-kids"));

	expect(progress.status).toBe(200);
	expect(await progress.json()).toMatchObject({ status: "in_progress" });
	expect(suggestion.status).toBe(200);
	expect(await suggestion.json()).toMatchObject({ suggestion: { mediaFileId: fileGId } });
});
