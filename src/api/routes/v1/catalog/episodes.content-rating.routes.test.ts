// awaits: sequential-file — the profile, policy and title rows are written before each request
import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { profilePoliciesService } from "@/services/admin/access/profile-policies.service";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertProfilePolicies,
	insertProfiles,
	insertSeasons,
	insertUsers,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { episodesRoutes } from "./episodes.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(responseCacheMiddleware).use(episodesRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

function episodeRequest(): Request {
	return new Request("http://localhost/episodes/e-1", {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-kids" },
	});
}

beforeEach(async () => {
	clearRateLimitBuckets();
	invalidateResponseBodies();
	stubs.push(stubSignedInSession("user-1"));
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfilePolicies(client(), { id: "policy-kids", name: "Kids", rules: {} });
	await insertProfiles(client(), { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
	await insertLibraries(client(), { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertMetadata(client(), {
		id: "show-1",
		stableKey: "show-1",
		title: "Show",
		type: "tv_show",
		releaseDate: "2026-01-01",
		contentRating: "R",
	});
	await insertSeasons(client(), { id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 });
	await insertEpisodes(client(), { id: "e-1", stableKey: "e-1", seasonId: "season-1", episodeNumber: 1, title: "Pilot" });
	await insertMediaFiles(client(), {
		id: "mf-1",
		libraryId: "lib-tv",
		metadataId: "show-1",
		episodeId: "e-1",
		filePath: "/tv/e1.mkv",
		fileName: "e1.mkv",
	});
});

const restriction = { "content.restrictRatings": true, "content.allowedRatings": ["G"], "content.includeUnrated": false };

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	profilePoliciesRepository.invalidate();
	profilesRepository.invalidateCached("profile-kids");
	invalidateResponseBodies();
	clearRateLimitBuckets();
});

test("tightening a profile policy drops its cached episode reads", async () => {
	const first = await app.handle(episodeRequest());
	expect(first.status).toBe(200);

	await profilePoliciesService.update("policy-kids", { rules: restriction });
	const response = await app.handle(episodeRequest());

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Episode", entityId: "e-1" },
	});
});

test("assigning a policy to a profile drops that profile's cached episode reads", async () => {
	await profilePoliciesService.update("policy-kids", { rules: restriction });
	await profilesRepository.updateAndRead("profile-kids", { policyId: null });
	const first = await app.handle(episodeRequest());
	expect(first.status).toBe(200);

	await profilesRepository.updateAndRead("profile-kids", { policyId: "policy-kids" });
	const response = await app.handle(episodeRequest());

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Episode", entityId: "e-1" },
	});
});

test("deleting a policy drops the cached episode list of a profile it released", async () => {
	await profilePoliciesService.update("policy-kids", { rules: restriction });
	const first = await app.handle(
		new Request("http://localhost/episodes", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-kids" },
		}),
	);
	expect(first.status).toBe(200);
	expect(((await first.json()) as { data: Array<{ id: string }> }).data).toEqual([]);

	await profilePoliciesService.delete("policy-kids");
	const response = await app.handle(
		new Request("http://localhost/episodes", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-kids" },
		}),
	);

	expect(response.status).toBe(200);
	expect(((await response.json()) as { data: Array<{ id: string }> }).data.map((row) => row.id)).toEqual(["e-1"]);
});
