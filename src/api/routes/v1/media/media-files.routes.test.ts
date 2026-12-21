import { afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { adminFragments } from "@/api/middleware/auth/auth.middleware";
import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mediaChaptersRepository } from "@/repositories/media/media-chapters.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { mediaService } from "@/services/media/media-files/media-files.service";
import { trickplayAdminService } from "@/services/trickplay/trickplay-admin.service";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { mediaFilesRefreshAllWorker } from "@/workers/definitions/media/media-files-refresh-all.worker";
import { workerService } from "@/workers/worker.service";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import { insertPlaybackProgress } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { mediaFilesRoutes } from "./media-files.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(responseCacheMiddleware).use(mediaFilesRoutes);
const { client, statements, resetStatements } = useTestDatabase({ queryStats: true });
const stubs: MethodStub[] = [];

beforeEach(async () => {
	invalidateResponseBodies();
	profilesRepository.invalidateCached("profile-1");
	await client().insert(schema.users).values({ id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await client().insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Ada" });
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	restoreModuleMocks();
	profilesRepository.invalidateCached("profile-1");
});

test("media file markers reject an unauthenticated request", async () => {
	const response = await app.handle(new Request("http://localhost/media-files/media-1/markers"));

	expect(response.status).toBe(401);
});

test("the media file response exposes the probed color range of each video stream", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/color-range.mkv");
	await client()
		.insert(schema.mediaFileVideoStreams)
		.values([
			{
				mediaFileId,
				index: 0,
				codecName: "h264",
				width: 1920,
				height: 1080,
				isDefault: true,
				colorRange: "pc",
			},
			{ mediaFileId, index: 1, codecName: "h264", width: 640, height: 360 },
		]);

	const response = await app.handle(
		new Request(`http://localhost/media-files/${mediaFileId}?include=streams&fields=videoStreams`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { videoStreams: Array<{ index: number; colorRange: string | null }> };
	expect(body.videoStreams.map((stream) => [stream.index, stream.colorRange])).toEqual([
		[0, "pc"],
		[1, null],
	]);
});

test("a repeated media-files list is served from the short response cache until a write flushes it", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/list-cache.mkv");
	const realGetAll = mediaService.getAll.bind(mediaService);
	let listReads = 0;
	stubs.push(
		stubMethod(mediaService, "getAll", () => {
			listReads++;

			return realGetAll();
		}),
	);
	const list = () =>
		app.handle(
			new Request("http://localhost/media-files?limit=10", {
				headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
			}),
		);

	const first = await list();
	const second = await list();
	expect(first.status).toBe(200);
	expect(second.status).toBe(200);
	expect(((await first.json()) as { total: number }).total).toBe(1);
	expect(listReads).toBe(1);

	invalidateResponseBodies();
	await list();
	expect(listReads).toBe(2);
});

function mediaFileRequest(mediaFileId: string, query = ""): Request {
	return new Request(`http://localhost/media-files/${mediaFileId}${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

function mediaFileListRequest(query = ""): Request {
	return new Request(`http://localhost/media-files${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

interface MediaFileBody {
	id: string;
	fileName: string;
	state?: { inDefaultList: boolean; status: string; progressPercent: number | null };
	actions?: { play?: { allowed: boolean }; edit?: { allowed: boolean; code?: string } };
	videoStreams?: Array<{ codecName: string }>;
	audioStreams?: Array<{ codecName: string }>;
	subtitles?: unknown[];
	audioStreamCount?: number;
	subtitleCount?: number;
	artifacts?: Array<{ id: string; pluginId: string; kind: string; contentType: string }>;
	chapters?: Array<{ title: string | null; startSeconds: number; endSeconds: number; index: number }>;
}

test("a media file answers exactly its core row without streams, artifacts, chapters, state or actions", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/core-only.mkv");
	await client().insert(schema.mediaFileVideoStreams).values({ mediaFileId, index: 0, codecName: "h264", width: 1920, height: 1080 });

	const response = await app.handle(mediaFileRequest(mediaFileId));
	const body = (await response.json()) as MediaFileBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe(
		"bitRate,createdAt,duration,edition,episodeId,fileName,formatName,id,isDefault,isEnabled,libraryId,metadataId,movieId,qualityTag,size,source,sourceMtimeMs,updatedAt",
	);
	expect(body.fileName).toBe("core-only.mkv");
});

test("include=streams adds only the file's video, audio and subtitle tracks", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/with-streams.mkv");
	await client().insert(schema.mediaFileVideoStreams).values({ mediaFileId, index: 0, codecName: "h264", width: 1920, height: 1080 });
	await client().insert(schema.mediaFileAudioStreams).values({ mediaFileId, index: 1, codecName: "aac", channels: 2 });

	const response = await app.handle(mediaFileRequest(mediaFileId, "?include=streams"));
	const body = (await response.json()) as MediaFileBody;

	expect(response.status).toBe(200);
	expect(body.videoStreams?.map((stream) => stream.codecName)).toEqual(["h264"]);
	expect(body.audioStreams?.map((stream) => stream.codecName)).toEqual(["aac"]);
	expect(body.subtitles).toEqual([]);
	expect(body).not.toHaveProperty("library");
	expect(body).not.toHaveProperty("artifacts");
	expect(body).not.toHaveProperty("chapters");
	expect(body).not.toHaveProperty("state");
	expect(body).not.toHaveProperty("actions");
});

test("a projected stream count rides the by-id row without the stream rows", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/with-counts.mkv");
	await client().insert(schema.mediaFileAudioStreams).values({ mediaFileId, index: 1, codecName: "aac", channels: 2 });

	const response = await app.handle(mediaFileRequest(mediaFileId, "?fields=audioStreamCount,subtitleCount"));
	const body = (await response.json()) as MediaFileBody;

	expect(response.status).toBe(200);
	expect(body.audioStreamCount).toBe(1);
	expect(body.subtitleCount).toBe(0);
	expect(body).not.toHaveProperty("audioStreams");
});

test("include=actions adds the play decision and refuses editing without the permission", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/with-actions.mkv");

	const response = await app.handle(mediaFileRequest(mediaFileId, "?include=actions"));
	const body = (await response.json()) as MediaFileBody;

	expect(response.status).toBe(200);
	expect(body.actions?.play).toEqual({ allowed: true });
	expect(body.actions?.edit?.allowed).toBe(false);
	expect(body.actions?.edit?.code).toBe("permission.denied");
	expect(body).not.toHaveProperty("videoStreams");
	expect(body).not.toHaveProperty("state");
});

test("include=actions refuses editing for an administrator using a read-only API key", async () => {
	stubs.push(
		stubMethod(apiKeysService, "authenticate", async () => ({
			id: "key-readonly",
			scope: "read_only",
			expiresAt: null,
			user: { id: "admin-1", name: "Admin", email: "admin@example.com", role: "admin", banned: false, banExpires: null },
		})),
	);
	await client()
		.insert(schema.users)
		.values({ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	await client().insert(schema.profiles).values({ id: "admin-profile", userId: "admin-1", name: "Admin" });
	const mediaFileId = await insertMovieMediaFile(client(), "/media/read-only-actions.mkv");

	const response = await app.handle(
		new Request(`http://localhost/media-files/${mediaFileId}?include=actions`, {
			headers: { "x-api-key": "rv_readonly", "x-profile-id": "admin-profile" },
		}),
	);
	const body = (await response.json()) as MediaFileBody;

	expect(response.status).toBe(200);
	expect(body.actions?.play).toEqual({ allowed: true });
	expect(body.actions?.edit).toEqual({ allowed: false, code: "permission.denied" });
});

test("include=state adds the title's in-progress state at half the movie", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/with-state.mkv");
	await insertPlaybackProgress(client(), { profileId: "profile-1", mediaFileId, position: 500, duration: 1000, completed: false });

	const response = await app.handle(mediaFileRequest(mediaFileId, "?include=state"));
	const body = (await response.json()) as MediaFileBody;

	expect(response.status).toBe(200);
	expect(body.state).toEqual({ inDefaultList: false, status: "in_progress", progressPercent: 50 });
	expect(body).not.toHaveProperty("videoStreams");
	expect(body).not.toHaveProperty("actions");
});

test("include=chapters adds only the file's container chapters in playback order", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/with-chapters.mkv");
	await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [
		{ title: "Second", startSeconds: 600, endSeconds: 1200, index: 1 },
		{ title: "First", startSeconds: 0, endSeconds: 600, index: 0 },
	]);

	const response = await app.handle(mediaFileRequest(mediaFileId, "?include=chapters"));
	const body = (await response.json()) as MediaFileBody;

	expect(response.status).toBe(200);
	expect(body.chapters?.map((chapter) => ({ title: chapter.title, startSeconds: chapter.startSeconds }))).toEqual([
		{ title: "First", startSeconds: 0 },
		{ title: "Second", startSeconds: 600 },
	]);
	expect(body).not.toHaveProperty("artifacts");
	expect(body).not.toHaveProperty("videoStreams");
});

test("include=artifacts adds only the file's generated artifacts", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/with-artifacts.mkv");
	await client()
		.insert(schema.mediaArtifacts)
		.values({
			id: "artifact-1",
			stableKey: "artifact-1",
			mediaFileId,
			pluginId: "core",
			kind: "trickplay",
			contentType: "image/webp",
			storageKey: `${mediaFileId}/artifact-1`,
		});

	const response = await app.handle(mediaFileRequest(mediaFileId, "?include=artifacts"));
	const body = (await response.json()) as MediaFileBody;

	expect(response.status).toBe(200);
	expect(body.artifacts?.map((artifact) => ({ id: artifact.id, pluginId: artifact.pluginId, kind: artifact.kind }))).toEqual([
		{ id: "artifact-1", pluginId: "core", kind: "trickplay" },
	]);
	expect(body).not.toHaveProperty("chapters");
	expect(body).not.toHaveProperty("videoStreams");
});

test("an empty by-id fragment runs no existence read: the file row was already asserted", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/no-fragments.mkv");

	// Warm the profile policy and preference caches, so the measured request counts only its own reads.
	await (await app.handle(mediaFileRequest(mediaFileId, "?include=artifacts,chapters"))).text();
	invalidateResponseBodies();
	resetStatements();

	const response = await app.handle(mediaFileRequest(mediaFileId, "?include=artifacts,chapters"));
	const body = (await response.json()) as MediaFileBody;

	expect(response.status).toBe(200);
	expect(body.artifacts).toEqual([]);
	expect(body.chapters).toEqual([]);
	// The by-id read is the existence proof: without skipExistsCheck each empty
	// fragment adds its media_files PK select back (4 -> 6 statements).
	expect(statements()).toBe(4);
});

test("an unknown include name is refused with validation.invalid_include", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/unknown-include.mkv");

	const response = await app.handle(mediaFileRequest(mediaFileId, "?include=secrets"));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});

test("a media file list answers exactly the core rows without streams or library", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/list-core.mkv");
	await client().insert(schema.mediaFileVideoStreams).values({ mediaFileId, index: 0, codecName: "h264", width: 1920, height: 1080 });

	const response = await app.handle(mediaFileListRequest("?limit=10"));
	const body = (await response.json()) as { data: MediaFileBody[] };

	expect(response.status).toBe(200);
	expect(body.data[0]?.fileName).toBe("list-core.mkv");
	expect(
		Object.keys(body.data[0] ?? {})
			.toSorted()
			.join(","),
	).toBe(
		"bitRate,createdAt,duration,edition,episodeId,fileName,formatName,id,isDefault,isEnabled,libraryId,metadataId,movieId,qualityTag,size,source,sourceMtimeMs,updatedAt",
	);
});

test("a media file list q filters edition, quality tag and source case-insensitively", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const directorId = await insertMovieMediaFile(client(), "/media/q-director.mkv", "movie-q-1");
	const webId = await insertMovieMediaFile(client(), "/media/q-web.mkv", "movie-q-2");
	await client()
		.update(schema.mediaFiles)
		.set({ edition: "Director's Cut", qualityTag: "4K UHD", source: "BluRay" })
		.where(eq(schema.mediaFiles.id, directorId));
	await client()
		.update(schema.mediaFiles)
		.set({ edition: "Theatrical", qualityTag: "1080p", source: "WEB-DL" })
		.where(eq(schema.mediaFiles.id, webId));

	const byEdition = await app.handle(mediaFileListRequest("?limit=10&q=director's"));
	const byQuality = await app.handle(mediaFileListRequest("?limit=10&q=4K%20UHD"));
	const bySource = await app.handle(mediaFileListRequest("?limit=10&q=web-dl"));
	const editionBody = (await byEdition.json()) as { data: MediaFileBody[] };
	const qualityBody = (await byQuality.json()) as { data: MediaFileBody[] };
	const sourceBody = (await bySource.json()) as { data: MediaFileBody[] };

	expect(byEdition.status).toBe(200);
	expect(byQuality.status).toBe(200);
	expect(bySource.status).toBe(200);
	expect(editionBody.data.map((file) => file.id)).toEqual([directorId]);
	expect(qualityBody.data.map((file) => file.id)).toEqual([directorId]);
	expect(sourceBody.data.map((file) => file.id)).toEqual([webId]);
});

test("a media file list q with no match answers an empty page", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/q-empty.mkv");

	const response = await app.handle(mediaFileListRequest("?limit=10&q=no-such-media-file"));
	const body = (await response.json()) as { data: MediaFileBody[]; total: number };

	expect(response.status).toBe(200);
	expect(body.data).toEqual([]);
	expect(body.total).toBe(0);
});

test("a media file list combines q with an exact filter using AND", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const enabledId = await insertMovieMediaFile(client(), "/media/q-and-enabled.mkv", "movie-and-1");
	const disabledId = await insertMovieMediaFile(client(), "/media/q-and-disabled.mkv", "movie-and-2");
	await client().update(schema.mediaFiles).set({ qualityTag: "1080p", isEnabled: false }).where(eq(schema.mediaFiles.id, disabledId));
	await client().update(schema.mediaFiles).set({ qualityTag: "1080p" }).where(eq(schema.mediaFiles.id, enabledId));

	const enabled = await app.handle(mediaFileListRequest("?limit=10&q=1080p&available=true"));
	const disabled = await app.handle(mediaFileListRequest("?limit=10&q=1080p&available=false"));
	const enabledBody = (await enabled.json()) as { data: MediaFileBody[] };
	const disabledBody = (await disabled.json()) as { data: MediaFileBody[] };

	expect(enabled.status).toBe(200);
	expect(disabled.status).toBe(200);
	expect(enabledBody.data.map((file) => file.id)).toEqual([enabledId]);
	expect(disabledBody.data.map((file) => file.id)).toEqual([disabledId]);
});

test("a media file list with include=streams adds only the tracks", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/list-streams.mkv");
	await client().insert(schema.mediaFileVideoStreams).values({ mediaFileId, index: 0, codecName: "h264", width: 1920, height: 1080 });
	await client().insert(schema.mediaFileAudioStreams).values({ mediaFileId, index: 1, codecName: "aac", channels: 2 });

	const response = await app.handle(mediaFileListRequest("?limit=10&include=streams"));
	const body = (await response.json()) as { data: MediaFileBody[] };
	const row = body.data[0] as MediaFileBody;

	expect(response.status).toBe(200);
	expect(row.videoStreams?.map((stream) => stream.codecName)).toEqual(["h264"]);
	expect(row.audioStreams?.map((stream) => stream.codecName)).toEqual(["aac"]);
	expect(row.subtitles).toEqual([]);
	expect(row).not.toHaveProperty("library");
	expect(row).not.toHaveProperty("artifacts");
	expect(row).not.toHaveProperty("chapters");
	expect(row).not.toHaveProperty("state");
	expect(row).not.toHaveProperty("actions");
});

test("a media file list with include=state adds the title state at half the movie", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/list-state.mkv");
	await insertPlaybackProgress(client(), { profileId: "profile-1", mediaFileId, position: 500, duration: 1000, completed: false });

	const response = await app.handle(mediaFileListRequest("?limit=10&include=state"));
	const body = (await response.json()) as { data: MediaFileBody[] };

	expect(response.status).toBe(200);
	expect(body.data[0]?.state).toEqual({ inDefaultList: false, status: "in_progress", progressPercent: 50 });
	expect(body.data[0]).not.toHaveProperty("videoStreams");
});

/** Replaces the signed-in viewer with an administrator; each test sends a bearer token of its own, because the resolver caches by token. */
async function signInAdmin(userId: string, profileId: string): Promise<void> {
	await client()
		.insert(schema.users)
		.values({ id: userId, name: "Admin", email: `${userId}@example.com`, emailVerified: true, role: "admin" });
	await client().insert(schema.profiles).values({ id: profileId, userId, name: "Admin" });
	stubs.push(stubSignedInSession(userId, "admin"));
}

function bulkRefreshRequest(body: unknown, token: string, profileId: string): Request {
	return new Request("http://localhost/media-files/bulk-refresh", {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-profile-id": profileId },
		body: JSON.stringify(body),
	});
}

test("a bulk refresh with all:true queues a full media refresh and answers the queued operation", async () => {
	await signInAdmin("admin-refresh-all", "profile-admin-refresh-all");
	workerService.registry.register(mediaFilesRefreshAllWorker);
	try {
		const response = await app.handle(bulkRefreshRequest({ all: true }, "admin-refresh-all-token", "profile-admin-refresh-all"));
		const operations = await client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);

		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({ success: true, operationId: operations[0]?.id, status: "pending" });
	} finally {
		workerService.registry.unregister(mediaFilesRefreshAllWorker.id);
	}
});

test("a bulk refresh with ids reports each listed file's outcome", async () => {
	await signInAdmin("admin-refresh-ids", "profile-admin-refresh-ids");

	const response = await app.handle(bulkRefreshRequest({ ids: ["missing-file"] }, "admin-refresh-ids-token", "profile-admin-refresh-ids"));

	expect(response.status).toBe(202);
	expect(await response.json()).toEqual({
		dryRun: false,
		summary: { ok: 0, failed: 1, skipped: 0 },
		results: [{ id: "missing-file", status: "error", code: "entity.not_found" }],
	});
});

test("the removed POST /media-files/refresh path answers 404", async () => {
	await signInAdmin("admin-refresh-old", "profile-admin-refresh-old");

	const response = await app.handle(
		new Request("http://localhost/media-files/refresh", {
			method: "POST",
			headers: { authorization: "Bearer admin-refresh-old-token", "x-profile-id": "profile-admin-refresh-old" },
		}),
	);

	expect(response.status).toBe(404);
});

test("a media file list refuses an unknown include name with validation.invalid_include", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/list-unknown-include.mkv");

	const response = await app.handle(mediaFileListRequest("?limit=10&include=secrets"));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});

test("trickplay generation is queued from the media file path", async () => {
	await signInAdmin("admin-trickplay", "profile-admin-trickplay");
	stubs.push(stubMethod(trickplayAdminService, "enqueueGeneration", async () => ({ operationId: "op-trickplay" })));

	const response = await app.handle(
		new Request("http://localhost/media-files/m-1/trickplay", {
			method: "POST",
			headers: { authorization: "Bearer admin-trickplay-token", "x-profile-id": "profile-admin-trickplay" },
		}),
	);

	expect(response.status).toBe(202);
	expect(await response.json()).toEqual({ success: true, operationId: "op-trickplay", status: "pending" });
});

test("trickplay previews are removed from the media file path", async () => {
	await signInAdmin("admin-trickplay-del", "profile-admin-trickplay-del");
	stubs.push(stubMethod(trickplayAdminService, "deletePreviews", async () => ({ mediaFiles: 1, artifacts: 2 })));

	const response = await app.handle(
		new Request("http://localhost/media-files/m-1/trickplay", {
			method: "DELETE",
			headers: { authorization: "Bearer admin-trickplay-del-token", "x-profile-id": "profile-admin-trickplay-del" },
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ mediaFiles: 1, artifacts: 2, dryRun: false });
});

test("the list evaluates the admin fragment check once for the page, not once per row", async () => {
	stubs.push(stubSignedInSession("user-1"));
	for (const id of ["hoist-a", "hoist-b", "hoist-c"]) await insertMovieMediaFile(client(), `/media/${id}.mkv`, `meta-${id}`);
	let calls = 0;
	const realAdminFragments = adminFragments;
	mockModuleWithRealExports("@/api/middleware/auth/auth.middleware", {
		adminFragments: (...args: Parameters<typeof adminFragments>) => {
			calls++;
			return realAdminFragments(...args);
		},
	});

	const response = await app.handle(mediaFileListRequest("?limit=10"));

	expect(response.status).toBe(200);
	expect(calls).toBe(1);
});

test("the by-id GET resolves the active profile policy once", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/policy-once.mkv");
	let calls = 0;
	const realResolveProfilePolicy = resolveProfilePolicy;
	mockModuleWithRealExports("@/services/users/profiles/profile-policy.service", {
		resolveProfilePolicy: async (...args: Parameters<typeof resolveProfilePolicy>) => {
			calls++;
			return await realResolveProfilePolicy(...args);
		},
	});

	const response = await app.handle(mediaFileRequest(mediaFileId));

	expect(response.status).toBe(200);
	expect(calls).toBe(1);
});
