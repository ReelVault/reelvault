import { afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginAccessBus } from "@/system/extensions/plugin.access";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { lookupRoutes } from "./lookup.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(lookupRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];
const unregisterPolicies: Array<() => void> = [];
const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };

beforeEach(async () => {
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	stubs.push(stubSignedInSession("user-1"));
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	for (const unregister of unregisterPolicies.splice(0)) unregister();
});

function get(path: string, profileId?: string) {
	const requestHeaders = profileId === undefined ? headers : { authorization: headers.authorization, "x-profile-id": profileId };

	return app.handle(new Request(`http://localhost${path}`, { headers: requestHeaders }));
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

test("subtitle lookup refuses a media file above the active profile's rating ceiling", async () => {
	await insertProfilePolicies(client(), {
		id: "policy-pg",
		name: "Up to PG",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	});
	await insertProfiles(client(), { id: "profile-pg", userId: "user-1", name: "Kids", policyId: "policy-pg" });
	const fileId = await insertMovieMediaFile(client(), "/media/rated-r.mkv", "movie-r");
	await client().update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "movie-r"));

	const response = await get(`/lookup/subtitles?mediaFileId=${fileId}&language=en`, "profile-pg");

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-r" },
	});
});

test("subtitle lookup refuses a profile whose policy blocks playback", async () => {
	await insertProfilePolicies(client(), { id: "policy-block", name: "Blocked", rules: { "playback.block": true } });
	await insertProfiles(client(), { id: "profile-blocked", userId: "user-1", name: "Blocked", policyId: "policy-block" });
	const fileId = await insertMovieMediaFile(client(), "/media/allowed.mkv", "movie-g");

	const response = await get(`/lookup/subtitles?mediaFileId=${fileId}&language=en`, "profile-blocked");

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "profile.playback_blocked" });
});

test("subtitle lookup honors a plugin access denial for subtitle reads", async () => {
	const fileId = await insertMovieMediaFile(client(), "/media/plugin.mkv", "movie-plugin");
	const checks: Array<{ resource: string; action: string }> = [];
	unregisterPolicies.push(
		pluginAccessBus.register("test-subtitle-policy", {
			id: "deny-subtitle-read",
			beforeAccess: (context) => {
				checks.push({ resource: context.resource, action: context.action });

				return { allowed: false, code: "stream.plugin_denied", message: "Not available in your region" };
			},
		}),
	);

	const response = await get(`/lookup/subtitles?mediaFileId=${fileId}&language=en`);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "stream.plugin_denied" });
	expect(checks).toEqual([{ resource: "subtitle", action: "read" }]);
});
