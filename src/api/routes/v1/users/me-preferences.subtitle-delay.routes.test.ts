import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { subtitleDelayRoutes } from "./me-preferences.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(subtitleDelayRoutes);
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

test("subtitle delay endpoints save and reset a series value", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1", "content-type": "application/json" };
	const path = "http://localhost/me/series-preferences/meta-delay/subtitle-delay";

	const saved = await app.handle(new Request(path, { method: "PUT", headers, body: JSON.stringify({ delayMs: -2_000 }) }));
	expect(saved.status).toBe(200);
	expect(await saved.json()).toEqual({ metadataId: "meta-delay", subtitleDelayMs: -2_000 });

	const read = await app.handle(new Request(path, { headers }));
	expect(read.status).toBe(200);
	expect(await read.json()).toEqual({ metadataId: "meta-delay", subtitleDelayMs: -2_000 });

	const reset = await app.handle(new Request(path, { method: "DELETE", headers }));
	expect(reset.status).toBe(200);
	expect(await reset.json()).toEqual({ metadataId: "meta-delay", subtitleDelayMs: 0 });
});

test("subtitle delay endpoints expose the effective file value and isolate profiles", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/delayed.mkv", "meta-delay");
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1", "content-type": "application/json" };
	const path = `http://localhost/me/media-files/${mediaFileId}/subtitle-delay`;

	const series = await app.handle(
		new Request("http://localhost/me/series-preferences/meta-delay/subtitle-delay", {
			method: "PUT",
			headers,
			body: JSON.stringify({ delayMs: -1_000 }),
		}),
	);
	expect(series.status).toBe(200);

	const saved = await app.handle(new Request(path, { method: "PUT", headers, body: JSON.stringify({ delayMs: 1_500 }) }));
	expect(saved.status).toBe(200);
	expect(await saved.json()).toEqual({ mediaFileId, subtitleDelayMs: 1_500 });

	const reset = await app.handle(new Request(path, { method: "DELETE", headers }));
	expect(reset.status).toBe(200);
	expect(await reset.json()).toEqual({ mediaFileId, subtitleDelayMs: -1_000 });

	const other = await app.handle(new Request(path, { headers: { ...headers, "x-profile-id": "profile-2" } }));
	expect(other.status).toBe(200);
	expect(await other.json()).toEqual({ mediaFileId, subtitleDelayMs: 0 });
});

test("subtitle delay endpoints refuse a shift beyond the supported bounds", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/out-of-bounds.mkv", "meta-bounds");

	const response = await app.handle(
		new Request(`http://localhost/me/media-files/${mediaFileId}/subtitle-delay`, {
			method: "PUT",
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1", "content-type": "application/json" },
			body: JSON.stringify({ delayMs: 10_001 }),
		}),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
});
