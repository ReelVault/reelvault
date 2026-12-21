import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { compressionMiddleware } from "@/api/middleware/http/compression.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { requestDedupMiddleware } from "@/api/middleware/http/request-dedup.middleware";
import { serverConfig } from "@/config/server/server.config";
import { subtitleContentCache } from "@/modules/subtitles/content/subtitle-content.cache";
import { subtitlesService } from "@/modules/subtitles/core/subtitles.service";
import { subtitleInfoCache } from "@/modules/subtitles/info/subtitle-info.cache";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { subtitlesRepository } from "@/repositories/subtitles/subtitles.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { createDirectory } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertProfiles, insertSubtitles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { subtitlesRoutes } from "./subtitles.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(subtitlesRoutes);
// The production dedupe-before-cache order: the content route enrolls in
// dedupe only, so these rows pin its headers and coalescing without a cache.
const dedupApp = new Elysia()
	.use(domainErrorsMiddleware)
	.use(requestDedupMiddleware)
	.use(responseCacheMiddleware)
	.use(compressionMiddleware)
	.use(cors({ origin: () => true }))
	.use(subtitlesRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];
const profileIds = ["profile-adult", "profile-blocked"];
const CONTENT_BODY = "WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nHello cues\n";
const CONTENT_PATH = join(serverConfig.paths.subtitles, "route-content.eng.vtt");

beforeEach(async () => {
	clearRateLimitBuckets();
	for (const id of profileIds) profilesRepository.invalidateCached(id);
	await subtitleInfoCache.invalidateAndWait("sub-1");
	subtitleContentCache.invalidate("sub-1");
});

afterEach(async () => {
	for (const stub of stubs.splice(0)) stub.restore();
	for (const id of profileIds) profilesRepository.invalidateCached(id);
	await subtitleInfoCache.invalidateAndWait("sub-1");
	subtitleContentCache.invalidate("sub-1");
});

/** One external subtitle served to an unrestricted and a playback-blocked profile. */
async function seedContentWorld(): Promise<void> {
	stubs.push(stubSignedInSession("user-1"));
	await insertUsers(client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await insertProfilePolicies(client(), { id: "policy-block", name: "Blocked", rules: { "playback.block": true } });
	await insertProfiles(client(), [
		{ id: "profile-adult", userId: "user-1", name: "Adult" },
		{ id: "profile-blocked", userId: "user-1", name: "Blocked", policyId: "policy-block" },
	]);
	const mediaFileId = await insertMovieMediaFile(client(), "/media/movie.mkv", "meta-content");
	await createDirectory(serverConfig.paths.subtitles);
	await Bun.write(CONTENT_PATH, CONTENT_BODY);
	await insertSubtitles(client(), [{ id: "sub-1", mediaFileId, language: "eng", format: "vtt", type: "external", filePath: CONTENT_PATH }]);
}

/** One embedded subtitle of a movie file, served to an unrestricted and a playback-blocked profile. */
async function seedEmbeddedContentWorld(): Promise<string> {
	stubs.push(stubSignedInSession("user-1"));
	await insertUsers(client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await insertProfilePolicies(client(), { id: "policy-block", name: "Blocked", rules: { "playback.block": true } });
	await insertProfiles(client(), [
		{ id: "profile-adult", userId: "user-1", name: "Adult" },
		{ id: "profile-blocked", userId: "user-1", name: "Blocked", policyId: "policy-block" },
	]);
	const mediaFileId = await insertMovieMediaFile(client(), "/media/movie.mkv", "meta-content");
	await insertSubtitles(client(), [{ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 }]);

	return mediaFileId;
}

function getContent(id: string, profileId: string): Promise<Response> {
	return app.handle(
		new Request(`http://localhost/subtitles/${id}/content`, { headers: { authorization: "Bearer test", "x-profile-id": profileId } }),
	);
}

function getContentDeduped(id: string, profileId: string): Promise<Response> {
	return dedupApp.handle(
		new Request(`http://localhost/subtitles/${id}/content`, { headers: { authorization: "Bearer test", "x-profile-id": profileId } }),
	);
}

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
	const body = (await response.json()) as { id: string; contentUrl?: string };
	expect(body).toMatchObject({ mediaFileId, language: "pl", format: "subrip", type: "embedded", streamIndex: 3 });
	expect(body.contentUrl).toBe(`/v1/subtitles/${body.id}/content`);
});

test("POST /subtitles stores a multipart upload", async () => {
	stubs.push(stubSignedInSession("user-1", "admin"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/subtitle-upload.mkv", "meta-subtitle-upload");
	const form = new FormData();
	form.set("mediaFileId", mediaFileId);
	form.set("language", "pl");
	form.set("file", new File(["1\n00:00:01,000 --> 00:00:02,000\nCzesc\n"], "upload.srt"));

	const response = await app.handle(
		new Request("http://localhost/subtitles", { method: "POST", headers: { authorization: "Bearer test" }, body: form }),
	);

	expect(response.status).toBe(201);
	expect(await response.json()).toMatchObject({ mediaFileId, language: "pl" });
});

test("POST /subtitles routes a provider download body to the provider instead of create", async () => {
	stubs.push(stubSignedInSession("user-1", "admin"));

	const response = await app.handle(
		new Request("http://localhost/subtitles", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ mediaFileId: "mf-1", providerId: "no-such-provider", resultId: "r-1" }),
		}),
	);

	// The create branch would have refused the missing language/format; the provider branch runs instead.
	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "plugin.subtitle.provider_not_found" });
});

test("the retired subtitle write paths answer 404", async () => {
	stubs.push(stubSignedInSession("user-1", "admin"));

	const upload = await app.handle(
		new Request("http://localhost/subtitles/upload", { method: "POST", headers: { authorization: "Bearer test" } }),
	);
	const download = await app.handle(
		new Request("http://localhost/subtitles/providers/provider-1/download", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ mediaFileId: "mf-1", subtitleId: "sub-1" }),
		}),
	);

	expect([upload.status, download.status]).toEqual([404, 404]);
});

test("serves subtitle content to an allowed profile when its info is not cached", async () => {
	await seedContentWorld();

	const response = await getContent("sub-1", "profile-adult");

	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("text/vtt");
	expect(await response.text()).toBe(CONTENT_BODY);
});

test("serves subtitle content to an allowed profile when its info is already cached", async () => {
	await seedContentWorld();
	await subtitleInfoCache.getOrSet("sub-1");

	const response = await getContent("sub-1", "profile-adult");

	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("text/vtt");
	expect(await response.text()).toBe(CONTENT_BODY);
});

test("reads no subtitle row for a content request served from the info cache", async () => {
	await seedContentWorld();
	await subtitleInfoCache.getOrSet("sub-1");
	const findByPrimaryId = subtitlesRepository.findByPrimaryId.bind(subtitlesRepository);
	const rowReads = stubMethod(subtitlesRepository, "findByPrimaryId", (params: Parameters<typeof findByPrimaryId>[0]) =>
		findByPrimaryId(params),
	);
	stubs.push(rowReads);

	const response = await getContent("sub-1", "profile-adult");

	expect(response.status).toBe(200);
	expect(await response.text()).toBe(CONTENT_BODY);
	expect(rowReads.calls).toHaveLength(0);
});

test("refuses subtitle content to a blocked profile when its info is not cached", async () => {
	await seedContentWorld();

	const response = await getContent("sub-1", "profile-blocked");
	const body = (await response.json()) as { status: number; code: string };

	expect(response.status).toBe(403);
	expect(body.status).toBe(403);
	expect(body.code).toBe("profile.playback_blocked");
});

test("subtitle metadata applies the profile's full media access policy", async () => {
	await seedContentWorld();
	const read = (profileId: string) =>
		app.handle(
			new Request("http://localhost/subtitles/sub-1", {
				headers: { authorization: "Bearer test", "x-profile-id": profileId },
			}),
		);

	const allowed = await read("profile-adult");
	const blocked = await read("profile-blocked");

	expect(allowed.status).toBe(200);
	expect(blocked.status).toBe(403);
	expect(await blocked.json()).toMatchObject({ code: "profile.playback_blocked" });
});

test("refuses subtitle content to a blocked profile when its info is already cached", async () => {
	await seedContentWorld();
	await subtitleInfoCache.getOrSet("sub-1");

	const response = await getContent("sub-1", "profile-blocked");
	const body = (await response.json()) as { status: number; code: string };

	expect(response.status).toBe(403);
	expect(body.status).toBe(403);
	expect(body.code).toBe("profile.playback_blocked");
});

test("answers not found rather than forbidden for a missing subtitle requested by a blocked profile", async () => {
	await seedContentWorld();

	const response = await getContent("missing", "profile-blocked");
	const body = (await response.json()) as { status: number; code: string; params: { entityType: string; entityId: string } };

	expect(response.status).toBe(404);
	expect(body.status).toBe(404);
	expect(body.code).toBe("entity.not_found");
	expect(body.params).toEqual({ entityType: "Subtitle", entityId: "missing" });
});

test("reads the subtitle row once for a cold content request", async () => {
	await seedContentWorld();
	const findByPrimaryId = subtitlesRepository.findByPrimaryId.bind(subtitlesRepository);
	const rowReads = stubMethod(subtitlesRepository, "findByPrimaryId", (params: Parameters<typeof findByPrimaryId>[0]) =>
		findByPrimaryId(params),
	);
	stubs.push(rowReads);

	const response = await getContent("sub-1", "profile-adult");

	expect(response.status).toBe(200);
	expect(await response.text()).toBe(CONTENT_BODY);
	expect(rowReads.calls).toHaveLength(1);
});

test("answers not found for an embedded track whose media file is gone", async () => {
	const mediaFileId = await seedEmbeddedContentWorld();
	stubs.push(stubMethod(mediaRepository, "findForSubtitleExtraction", () => Promise.resolve(null)));

	const response = await getContent("sub-1", "profile-adult");
	const body = (await response.json()) as { status: number; code: string; params: { entityType: string; entityId: string } };

	expect(response.status).toBe(404);
	expect(body.status).toBe(404);
	expect(body.code).toBe("entity.not_found");
	expect(body.params).toEqual({ entityType: "Media file", entityId: mediaFileId });
});

test("refuses a blocked profile before reporting the missing media file of an embedded track", async () => {
	await seedEmbeddedContentWorld();
	stubs.push(stubMethod(mediaRepository, "findForSubtitleExtraction", () => Promise.resolve(null)));

	const response = await getContent("sub-1", "profile-blocked");
	const body = (await response.json()) as { status: number; code: string };

	expect(response.status).toBe(403);
	expect(body.status).toBe(403);
	expect(body.code).toBe("profile.playback_blocked");
});

test("answers not found instead of serving cached content after the subtitle is deleted through the service", async () => {
	await seedContentWorld();
	const primed = await getContent("sub-1", "profile-adult");
	expect(primed.status).toBe(200);
	expect(await primed.text()).toBe(CONTENT_BODY);

	await subtitlesService.delete("sub-1");

	const response = await getContent("sub-1", "profile-adult");
	const body = (await response.json()) as { status: number; code: string; params: { entityType: string; entityId: string } };

	expect(response.status).toBe(404);
	expect(body.status).toBe(404);
	expect(body.code).toBe("entity.not_found");
	expect(body.params).toEqual({ entityType: "Subtitle", entityId: "sub-1" });
});

test("serves subtitle content with private cache-control and cookie vary on the dedupe-only route", async () => {
	await seedContentWorld();

	const response = await getContentDeduped("sub-1", "profile-adult");

	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("text/vtt");
	expect(response.headers.get("cache-control")).toBe("private, no-cache");
	expect(response.headers.get("vary")).toBe("Origin, Accept-Encoding, Cookie");
	expect(await response.text()).toBe(CONTENT_BODY);
});

test("answers 304 with the same validators when a client revalidates subtitle content on the dedupe-only route", async () => {
	await seedContentWorld();
	const first = await getContentDeduped("sub-1", "profile-adult");
	const etag = first.headers.get("etag") ?? "";
	expect(first.status).toBe(200);
	expect(await first.text()).toBe(CONTENT_BODY);

	const response = await dedupApp.handle(
		new Request("http://localhost/subtitles/sub-1/content", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-adult", "if-none-match": etag },
		}),
	);

	expect(response.status).toBe(304);
	expect(response.headers.get("etag")).toBe(etag);
	expect(response.headers.get("cache-control")).toBe("private, no-cache");
	expect(response.headers.get("vary")).toBe("Origin, Accept-Encoding, Cookie");
	expect(await response.text()).toBe("");
});

test("keeps the private vary on the not-found answer for a missing subtitle on the dedupe-only route", async () => {
	await seedContentWorld();

	const response = await getContentDeduped("missing", "profile-adult");
	const body = (await response.json()) as { status: number; code: string; params: { entityType: string; entityId: string } };

	expect(response.status).toBe(404);
	expect(body.code).toBe("entity.not_found");
	expect(body.params).toEqual({ entityType: "Subtitle", entityId: "missing" });
	expect(response.headers.get("vary")).toBe("Origin, Accept-Encoding, Cookie");
});

test("runs the subtitle handler once for five concurrent identical content requests", async () => {
	await seedContentWorld();
	let open!: () => void;
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	const original = subtitlesService.getSubtitleMediaFileId.bind(subtitlesService);
	const lookups = stubMethod(subtitlesService, "getSubtitleMediaFileId", async (id: never) => {
		await gate;
		return await original(id);
	});
	stubs.push(lookups);

	const pending = [
		getContentDeduped("sub-1", "profile-adult"),
		getContentDeduped("sub-1", "profile-adult"),
		getContentDeduped("sub-1", "profile-adult"),
		getContentDeduped("sub-1", "profile-adult"),
		getContentDeduped("sub-1", "profile-adult"),
	];
	// One macrotask turn: every follower has joined the in-flight leader or has not.
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	open();
	const responses = await Promise.all(pending);

	expect(lookups.calls).toHaveLength(1);
	for (const response of responses) {
		expect(response.status).toBe(200);
		expect(response.headers.get("vary")).toBe("Origin, Accept-Encoding, Cookie");
	}
	// Followers hold clones of the leader's file-backed body; consume them
	// together, as concurrent clients would.
	for (const body of await Promise.all(responses.map((response) => response.text()))) {
		expect(body).toBe(CONTENT_BODY);
	}
});
