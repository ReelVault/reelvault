import { afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertMetadata, insertProfilePolicies } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { mePreferenceResourceRoutes } from "./me-preferences.resources.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(mePreferenceResourceRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

beforeEach(async () => {
	invalidateResponseBodies();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
	await client().insert(schema.users).values({ id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await client()
		.insert(schema.profiles)
		.values([
			{ id: "profile-1", userId: "user-1", name: "Ada" },
			{ id: "profile-2", userId: "user-1", name: "Bob" },
		]);
	// The preference cache is process-wide; a fresh test database must not replay another test's delays.
	await profilePreferencesRepository.reset({ profileId: "profile-1" });
	await profilePreferencesRepository.reset({ profileId: "profile-2" });
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
});

const headers = { authorization: "Bearer test", "x-profile-id": "profile-1", "content-type": "application/json" };

function patch(path: string, body: unknown, extra: Record<string, string> = {}) {
	return app.handle(
		new Request(`http://localhost${path}`, { method: "PATCH", headers: { ...headers, ...extra }, body: JSON.stringify(body) }),
	);
}

async function insertSeries(metadataId: string, contentRating?: string): Promise<void> {
	await insertMetadata(client(), {
		id: metadataId,
		stableKey: metadataId,
		title: metadataId,
		type: "tv_show",
		releaseDate: "2020-01-01",
		...(contentRating === undefined ? {} : { contentRating }),
	});
}

test("series preferences PATCH saves the delay and null removes it", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertSeries("meta-delay");
	const path = "/me/series/meta-delay/preferences";

	const saved = await patch(path, { subtitleDelayMs: -2_000 });
	expect(saved.status).toBe(200);
	expect(await saved.json()).toMatchObject({ metadataId: "meta-delay", specialsPolicy: "separate", subtitleDelayMs: -2_000 });

	const read = await app.handle(new Request(`http://localhost${path}`, { headers }));
	expect(await read.json()).toMatchObject({ subtitleDelayMs: -2_000 });

	const reset = await patch(path, { subtitleDelayMs: null });
	expect(await reset.json()).toMatchObject({ subtitleDelayMs: 0 });
});

test("series preferences PATCH changes only the fields it carries", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertSeries("meta-merge");
	const path = "/me/series/meta-merge/preferences";

	await patch(path, { subtitleDelayMs: 500 });
	const response = await patch(path, { specialsPolicy: "hidden" });

	expect(await response.json()).toMatchObject({ specialsPolicy: "hidden", subtitleDelayMs: 500 });
});

test("media-file preferences expose the effective value and isolate profiles", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/delayed.mkv", "meta-delay");
	const path = `/me/media-files/${mediaFileId}/preferences`;

	await patch("/me/series/meta-delay/preferences", { subtitleDelayMs: -1_000 });

	const saved = await patch(path, { subtitleDelayMs: 1_500 });
	expect(saved.status).toBe(200);
	expect(await saved.json()).toEqual({ mediaFileId, subtitleDelayMs: 1_500, audioLanguage: null, subtitleLanguage: null });

	const reset = await patch(path, { subtitleDelayMs: null });
	expect(await reset.json()).toEqual({ mediaFileId, subtitleDelayMs: -1_000, audioLanguage: null, subtitleLanguage: null });

	const other = await app.handle(new Request(`http://localhost${path}`, { headers: { ...headers, "x-profile-id": "profile-2" } }));
	expect(await other.json()).toEqual({ mediaFileId, subtitleDelayMs: 0, audioLanguage: null, subtitleLanguage: null });
});

test("media-file preferences carry the track selection saved by playback", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/tracks.mkv", "meta-tracks");
	await client()
		.insert(schema.profileStreamPrefs)
		.values({ profileId: "profile-1", metadataId: "meta-tracks", audioLanguage: "en", subtitleLanguage: "pl" });

	const response = await app.handle(new Request(`http://localhost/me/media-files/${mediaFileId}/preferences`, { headers }));

	expect(await response.json()).toMatchObject({ mediaFileId, audioLanguage: "en", subtitleLanguage: "pl" });
});

test("media-file preferences refuse a shift beyond the supported bounds", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/out-of-bounds.mkv", "meta-bounds");

	const response = await patch(`/me/media-files/${mediaFileId}/preferences`, { subtitleDelayMs: 10_001 });

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
});

test("series preferences PATCH rejects a series from Next Up and marks it for rewatch, each independently", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertSeries("meta-next-up");
	const path = "/me/series/meta-next-up/preferences";

	const rejected = await patch(path, { nextUp: { rejected: true } });
	expect((await rejected.json()).nextUp).toEqual({ rejected: true, rewatch: false });

	const rewatch = await patch(path, { nextUp: { rewatch: true } });
	expect((await rewatch.json()).nextUp).toEqual({ rejected: true, rewatch: true });

	const restored = await patch(path, { nextUp: { rejected: false } });
	expect((await restored.json()).nextUp).toEqual({ rejected: false, rewatch: true });

	const other = await app.handle(new Request(`http://localhost${path}`, { headers: { ...headers, "x-profile-id": "profile-2" } }));
	expect((await other.json()).nextUp).toEqual({ rejected: false, rewatch: false });
});

test("series preferences refuse an unknown series on read and write without storing a preference", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const path = "/me/series/meta-unknown/preferences";

	const read = await app.handle(new Request(`http://localhost${path}`, { headers }));
	expect(read.status).toBe(404);
	expect(await read.json()).toMatchObject({
		statusCode: 404,
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "meta-unknown" },
	});

	const saved = await patch(path, { specialsPolicy: "hidden", subtitleDelayMs: 500 });
	expect(saved.status).toBe(404);
	expect(await saved.json()).toMatchObject({
		statusCode: 404,
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "meta-unknown" },
	});
	expect(await profilePreferencesRepository.getSeriesSpecialsPolicies({ profileId: "profile-1" })).toEqual({});
});

test("series preferences refuse a series above the profile rating ceiling exactly like a missing one", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertSeries("meta-r", "R");
	await insertSeries("meta-g", "G");
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G"], "content.includeUnrated": false },
	});
	await client().update(schema.profiles).set({ policyId: "policy-kids" }).where(eq(schema.profiles.id, "profile-1"));
	profilesRepository.invalidateCached("profile-1");

	const refused = await patch("/me/series/meta-r/preferences", { specialsPolicy: "hidden" });
	expect(refused.status).toBe(404);
	expect(await refused.json()).toMatchObject({
		statusCode: 404,
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "meta-r" },
	});
	expect(await profilePreferencesRepository.getSeriesSpecialsPolicies({ profileId: "profile-1" })).toEqual({});

	const readRefused = await app.handle(new Request("http://localhost/me/series/meta-r/preferences", { headers }));
	expect(readRefused.status).toBe(404);

	const allowed = await patch("/me/series/meta-g/preferences", { specialsPolicy: "hidden" });
	expect(allowed.status).toBe(200);
	expect(await profilePreferencesRepository.getSeriesSpecialsPolicies({ profileId: "profile-1" })).toEqual({ "meta-g": "hidden" });
});
