import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { openapi } from "@elysiajs/openapi";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { UP_TO_PG } from "../../../../../tests/helpers/kids-policy.fixture";
import { insertMovieMediaFile, insertSeriesEpisode } from "../../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertProfiles, insertVerifiedUser } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { downloadsRoutes } from "./downloads.routes";

interface DownloadsPage {
	data: Array<{
		id: string;
		pinned?: boolean;
		type?: string;
		mediaType?: string | null;
		title?: string;
		seasonNumber?: number | null;
		episodeNumber?: number | null;
		episodeTitle?: string | null;
		status: string;
	}>;
	page: number;
	limit: number;
	total: number;
	totalPages: number;
	hasMore: boolean;
	quota: { usedBytes: number; maxBytes: number };
}

interface BulkResult {
	dryRun: boolean;
	summary: { ok: number; failed: number; skipped: number };
	results: Array<{ id: string; status: string; code?: string }>;
}

interface SmartPlanBody {
	metadataId: string;
	total: number;
	downloaded: number;
	remaining: number;
	progress: string;
	queue: Array<{ episodeId: string; mediaFileId: string; seasonNumber: number; episodeNumber: number }>;
}

interface ProblemEnvelope {
	type: string;
	title: string;
	status: number;
	detail: string;
	instance: string;
	statusCode: number;
	code: string;
}

interface OpenApiResponse {
	content?: Record<string, { schema?: Record<string, unknown> } | undefined> | undefined;
}

interface OpenApiOperation {
	responses?: Record<string, OpenApiResponse>;
}

interface OpenApiDocument {
	paths?: Record<string, { get?: OpenApiOperation | undefined; post?: OpenApiOperation | undefined } | undefined> | undefined;
}

const app = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(downloadsRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

const HEADERS = { authorization: "Bearer test", "x-profile-id": "profile-1" };

function at(day: number): Date {
	return new Date(Date.UTC(2026, 0, day));
}

function daysAgo(days: number): Date {
	return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

beforeEach(async () => {
	clearRateLimitBuckets();
	stubs.push(stubSignedInSession("user-1"));
	await insertVerifiedUser(client(), "user-1", "Ann");
	await insertProfiles(client(), [
		{ id: "profile-1", userId: "user-1", name: "Ann" },
		{ id: "profile-2", userId: "user-1", name: "Ben" },
	]);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	systemSettingsStore.clearRuntimeValues();
	removeTreeSync(serverConfig.paths.downloads);
});

async function get(path: string) {
	const response = await app.handle(new Request(`http://localhost${path}`, { headers: HEADERS }));

	return { status: response.status, body: (await response.json()) as DownloadsPage & { code?: string } };
}

async function post(path: string, body: unknown) {
	const response = await app.handle(
		new Request(`http://localhost${path}`, {
			method: "POST",
			headers: { ...HEADERS, "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	);

	return { status: response.status, body: (await response.json()) as BulkResult & { code?: string } };
}

async function seedDownload(values: {
	id: string;
	mediaFileId: string;
	status?: "pending" | "processing" | "completed" | "failed" | "cancelled";
	sizeBytes?: number | null;
	createdAt?: Date;
	profileId?: string;
	fileName?: string;
}): Promise<void> {
	await client()
		.insert(schema.downloads)
		.values({
			id: values.id,
			profileId: values.profileId ?? "profile-1",
			mediaFileId: values.mediaFileId,
			status: values.status ?? "completed",
			sizeBytes: values.sizeBytes ?? null,
			fileName: values.fileName ?? null,
			createdAt: values.createdAt ?? at(1),
		});
}

async function seedMovieFile(title = "Matrix", metadataId = "movie-1"): Promise<string> {
	const mediaFileId = await insertMovieMediaFile(client(), `/media/${metadataId}.mkv`, metadataId);
	await client().update(schema.metadata).set({ title }).where(eq(schema.metadata.id, metadataId));

	return mediaFileId;
}

/** A movie file whose title carries the given content rating. */
async function seedRatedMovieFile(title: string, metadataId: string, contentRating: string): Promise<string> {
	const mediaFileId = await seedMovieFile(title, metadataId);
	await client().update(schema.metadata).set({ contentRating }).where(eq(schema.metadata.id, metadataId));

	return mediaFileId;
}

async function seedSeriesFile(): Promise<string> {
	const { episodeId } = await insertSeriesEpisode(client(), null);
	const [file] = await client()
		.select({ id: schema.mediaFiles.id })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.episodeId, episodeId));
	if (!file) throw new Error("The series fixture must insert an episode file");

	return file.id;
}

function getForProfile(path: string, profileId: string): Promise<Response> {
	return app.handle(new Request(`http://localhost${path}`, { headers: { authorization: "Bearer test", "x-profile-id": profileId } }));
}

function postForProfile(path: string, body: unknown, profileId: string): Promise<Response> {
	return app.handle(
		new Request(`http://localhost${path}`, {
			method: "POST",
			headers: { authorization: "Bearer test", "x-profile-id": profileId, "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	);
}

/** Three regular episodes of one series at the given content rating, one file each. */
async function seedSmartSeries(metadataId: string, contentRating: string): Promise<void> {
	const dbClient = client();
	await dbClient.insert(schema.libraries).values({ id: `lib-${metadataId}`, name: metadataId, type: "tv_shows" });
	await dbClient
		.insert(schema.metadata)
		.values({ id: metadataId, stableKey: metadataId, title: metadataId, type: "tv_show", releaseDate: "2020-01-01", contentRating });
	await dbClient.insert(schema.seasons).values({ id: `season-${metadataId}`, stableKey: `${metadataId}-s1`, metadataId, seasonNumber: 1 });
	await dbClient.insert(schema.episodes).values(
		[1, 2, 3].map((number) => ({
			id: `ep-${metadataId}-${number}`,
			stableKey: `${metadataId}-e${number}`,
			seasonId: `season-${metadataId}`,
			episodeNumber: number,
		})),
	);
	await dbClient.insert(schema.mediaFiles).values(
		[1, 2, 3].map((number) => ({
			id: `file-${metadataId}-${number}`,
			libraryId: `lib-${metadataId}`,
			metadataId,
			episodeId: `ep-${metadataId}-${number}`,
			fileName: `${metadataId}-e${number}.mkv`,
			filePath: `/tv/${metadataId}-e${number}.mkv`,
			duration: 1_500,
			size: 100,
			isDefault: true,
		})),
	);
}

/** Puts the Kids ceiling (up to PG, unrated excluded) on profile-1. */
async function assignKidsPolicy(): Promise<void> {
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": UP_TO_PG, "content.includeUnrated": false },
	});
	await client().update(schema.profiles).set({ policyId: "policy-kids" }).where(eq(schema.profiles.id, "profile-1"));
}

/** Blocks downloads for profile-1. */
async function assignDownloadsBlockedPolicy(): Promise<void> {
	await insertProfilePolicies(client(), { id: "policy-blocked", name: "Blocked", rules: { "downloads.block": true } });
	await client().update(schema.profiles).set({ policyId: "policy-blocked" }).where(eq(schema.profiles.id, "profile-1"));
}

test("GET /v1/me/downloads/:jobId/file refuses a profile whose policy blocks downloads", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId });
	await insertProfilePolicies(client(), { id: "policy-blocked", name: "Blocked", rules: { "downloads.block": true } });
	await client().update(schema.profiles).set({ policyId: "policy-blocked" }).where(eq(schema.profiles.id, "profile-1"));

	const response = await app.handle(new Request("http://localhost/v1/me/downloads/dl-1/file", { headers: HEADERS }));
	const body = (await response.json()) as ProblemEnvelope;

	expect(response.status).toBe(403);
	expect(response.headers.get("content-type")).toStartWith("application/problem+json");
	expect(body).toMatchObject({
		title: "Forbidden",
		status: 403,
		detail: "You do not have permission to perform this request.",
		instance: "/v1/me/downloads/dl-1/file",
		statusCode: 403,
		code: "profile.downloads_blocked",
	});
});

test("GET /v1/me/downloads/:jobId/status answers 404 for a missing or not-owned job", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-owned", mediaFileId });
	await seedDownload({ id: "dl-foreign", mediaFileId, profileId: "profile-2" });

	const owned = await app.handle(new Request("http://localhost/v1/me/downloads/dl-owned", { headers: HEADERS }));
	const missing = await app.handle(new Request("http://localhost/v1/me/downloads/dl-missing", { headers: HEADERS }));
	const foreign = await app.handle(new Request("http://localhost/v1/me/downloads/dl-foreign", { headers: HEADERS }));

	expect(owned.status).toBe(200);
	expect(await owned.json()).toMatchObject({ id: "dl-owned" });
	expect(missing.status).toBe(404);
	expect(await missing.json()).toMatchObject({ code: "downloads.not_found" });
	expect(foreign.status).toBe(404);
	expect(await foreign.json()).toMatchObject({ code: "downloads.not_found" });
});

test("GET /v1/me/downloads/:jobId offers no write actions to a read-only API key", async () => {
	stubs.push(
		stubMethod(apiKeysService, "authenticate", async () => ({
			id: "key-readonly",
			scope: "read_only",
			expiresAt: null,
			user: { id: "user-1", name: "Ann", email: "user-1@example.com", role: "user", banned: false, banExpires: null },
		})),
	);
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId });

	const response = await app.handle(
		new Request("http://localhost/v1/me/downloads/dl-1", {
			headers: { "x-api-key": "rv_readonly", "x-profile-id": "profile-1" },
		}),
	);
	const body = (await response.json()) as { actions?: { cancel?: unknown; delete?: unknown } };

	expect(response.status).toBe(200);
	expect(body.actions?.cancel).toEqual({ allowed: false, code: "permission.denied" });
	expect(body.actions?.delete).toEqual({ allowed: false, code: "permission.denied" });
});

test("GET /v1/me/downloads/:jobId returns only the fields asked for and the full job without them", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId });

	const projected = await app.handle(new Request("http://localhost/v1/me/downloads/dl-1?fields=id,status", { headers: HEADERS }));
	const full = await app.handle(new Request("http://localhost/v1/me/downloads/dl-1", { headers: HEADERS }));

	expect(projected.status).toBe(200);
	expect(await projected.json()).toEqual({ id: "dl-1", status: "completed" });
	expect(full.status).toBe(200);
	const fullBody = (await full.json()) as { pinned?: boolean };
	expect(Object.keys(fullBody).toSorted()).toEqual([
		"actions",
		"createdAt",
		"downloadUrl",
		"errorCode",
		"fileName",
		"id",
		"mediaFileId",
		"metadataId",
		"pinned",
		"progressPercent",
		"quality",
		"sizeBytes",
		"status",
		"updatedAt",
	]);
	expect(fullBody.pinned).toBe(false);
});

test("GET /v1/me/downloads/:jobId answers 401 in the standard error envelope without a session", async () => {
	const response = await app.handle(new Request("http://localhost/v1/me/downloads/dl-1"));
	const body = (await response.json()) as ProblemEnvelope;

	expect(response.status).toBe(401);
	expect(response.headers.get("content-type")).toStartWith("application/problem+json");
	expect(body).toMatchObject({
		type: "https://reelvault.org/problems/auth.session_invalid",
		title: "Unauthorized",
		status: 401,
		detail: "Authentication is required.",
		instance: "/v1/me/downloads/dl-1",
		statusCode: 401,
		code: "auth.session_invalid",
	});
});

test("GET /v1/me/downloads/:jobId/file serves a completed job's artifact as an attachment", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-file", mediaFileId, status: "completed", fileName: "Heat.mp4" });
	const artifactPath = join(serverConfig.paths.downloads, "dl-file", "Heat.mp4");
	mkdirSync(join(serverConfig.paths.downloads, "dl-file"), { recursive: true });
	writeFileSync(artifactPath, "mp4-bytes");

	const response = await app.handle(new Request("http://localhost/v1/me/downloads/dl-file/file", { headers: HEADERS }));

	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("video/mp4");
	expect(response.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''Heat.mp4");
	expect(await response.text()).toBe("mp4-bytes");
});

test("GET /v1/me/downloads/:jobId/file reads the owned job row once to serve the finished file", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-file-once", mediaFileId, status: "completed", fileName: "Heat.mp4" });
	const artifactPath = join(serverConfig.paths.downloads, "dl-file-once", "Heat.mp4");
	mkdirSync(join(serverConfig.paths.downloads, "dl-file-once"), { recursive: true });
	writeFileSync(artifactPath, "mp4-bytes");

	const findById = spyOn(downloadsRepository, "findById");
	try {
		const response = await app.handle(new Request("http://localhost/v1/me/downloads/dl-file-once/file", { headers: HEADERS }));

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("mp4-bytes");
		expect(findById.mock.calls).toEqual([["dl-file-once"]]);
	} finally {
		findById.mockRestore();
	}
});

test("POST /v1/me/downloads/:jobId/retry reads the owned job row once to refuse a completed job", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-retry-once", mediaFileId, status: "completed", fileName: "Heat.mp4" });

	const findById = spyOn(downloadsRepository, "findById");
	try {
		const response = await app.handle(
			new Request("http://localhost/v1/me/downloads/dl-retry-once/retry", { method: "POST", headers: HEADERS }),
		);
		const body = (await response.json()) as ProblemEnvelope;

		expect(response.status).toBe(409);
		expect(body.code).toBe("downloads.not_retryable");
		expect(findById.mock.calls).toEqual([["dl-retry-once"]]);
	} finally {
		findById.mockRestore();
	}
});

test("POST /v1/me/downloads/:jobId/retry reads the owned job row once to refuse a missing or foreign job", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-retry-foreign", mediaFileId, status: "failed", profileId: "profile-2" });

	const findById = spyOn(downloadsRepository, "findById");
	try {
		const missing = await app.handle(
			new Request("http://localhost/v1/me/downloads/dl-retry-missing/retry", { method: "POST", headers: HEADERS }),
		);
		const foreign = await app.handle(
			new Request("http://localhost/v1/me/downloads/dl-retry-foreign/retry", { method: "POST", headers: HEADERS }),
		);

		expect(missing.status).toBe(404);
		expect(((await missing.json()) as ProblemEnvelope).code).toBe("download_not_found");
		expect(foreign.status).toBe(404);
		expect(((await foreign.json()) as ProblemEnvelope).code).toBe("download_not_found");
		expect(findById.mock.calls).toEqual([["dl-retry-missing"], ["dl-retry-foreign"]]);
	} finally {
		findById.mockRestore();
	}
});

test("the downloads OpenAPI contract documents the guard errors, the binary file and the missing job", async () => {
	const docsApp = new Elysia().use(openapi({ path: "/openapi" })).use(new Elysia({ prefix: "/v1" }).use(downloadsRoutes));
	const response = await docsApp.handle(new Request("http://localhost/openapi/json"));
	const document = (await response.json()) as OpenApiDocument;

	const fileResponses = document.paths?.["/v1/me/downloads/{jobId}/file"]?.get?.responses ?? {};
	const statusResponses = document.paths?.["/v1/me/downloads/{jobId}"]?.get?.responses ?? {};
	const cancelResponses = document.paths?.["/v1/me/downloads/{jobId}/cancel"]?.post?.responses ?? {};

	expect(Object.keys(fileResponses).toSorted()).toEqual(["200", "400", "401", "403", "404", "429"]);
	expect(fileResponses["200"]?.content?.["application/json"]?.schema).toEqual({});
	expect(Object.keys(statusResponses).toSorted()).toEqual(["200", "400", "401", "404", "429"]);
	expect(Object.keys(cancelResponses).toSorted()).toEqual(["200", "400", "401", "404", "409", "429"]);
});

test("GET /v1/me/downloads pages with the default limit and reports the page envelope", async () => {
	systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 1000);
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId, createdAt: at(1) });

	const { status, body } = await get("/v1/me/downloads");

	expect(status).toBe(200);
	expect(body).toMatchObject({ page: 1, limit: 20, total: 1, totalPages: 1, hasMore: false });
	expect(body.data.map((job) => job.id)).toEqual(["dl-1"]);
	expect(body.quota).toEqual({ usedBytes: 0, maxBytes: 1000 });
});

test("GET /v1/me/downloads returns only the fields asked for and full rows without them", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId });

	const projected = await get("/v1/me/downloads?fields=id");
	const full = await get("/v1/me/downloads");

	expect(projected.status).toBe(200);
	expect(Object.keys(projected.body.data[0] ?? {})).toEqual(["id"]);
	expect(projected.body.data[0]?.id).toBe("dl-1");
	expect(full.status).toBe(200);
	expect(Object.keys(full.body.data[0] ?? {}).toSorted()).toEqual([
		"actions",
		"createdAt",
		"downloadUrl",
		"errorCode",
		"fileName",
		"id",
		"mediaFileId",
		"metadataId",
		"progressPercent",
		"quality",
		"sizeBytes",
		"status",
		"updatedAt",
	]);
});

test("GET /v1/me/downloads slices a page from the server with literal page counters", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-old", mediaFileId, createdAt: at(1) });
	await seedDownload({ id: "dl-middle", mediaFileId, createdAt: at(2) });
	await seedDownload({ id: "dl-new", mediaFileId, createdAt: at(3) });

	const { status, body } = await get("/v1/me/downloads?page=2&limit=2");

	expect(status).toBe(200);
	expect(body).toMatchObject({ page: 2, limit: 2, total: 3, totalPages: 2, hasMore: false });
	expect(body.data.map((job) => job.id)).toEqual(["dl-old"]);
});

test("GET /v1/me/downloads hasMore stays true before the last page", async () => {
	const mediaFileId = await seedMovieFile();
	for (const day of [1, 2, 3]) await seedDownload({ id: `dl-${day}`, mediaFileId, createdAt: at(day) });

	const { body } = await get("/v1/me/downloads?page=1&limit=2");

	expect(body).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2, hasMore: true });
});

test("GET /v1/me/downloads caps an oversized limit at 100", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId });

	const atMax = await get("/v1/me/downloads?limit=100");
	const overMax = await get("/v1/me/downloads?limit=101");

	expect(atMax.status).toBe(200);
	expect(atMax.body.limit).toBe(100);
	expect(overMax.status).toBe(200);
	expect(overMax.body.limit).toBe(100);
});

test("GET /v1/me/downloads filters by status in SQL", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-pending", mediaFileId, status: "pending" });
	await seedDownload({ id: "dl-completed", mediaFileId, status: "completed" });

	const { body } = await get("/v1/me/downloads?status=pending");

	expect(body).toMatchObject({ total: 1, totalPages: 1 });
	expect(body.data.map((job) => job.id)).toEqual(["dl-pending"]);
});

test("GET /v1/me/downloads splits movies and series with their display fields", async () => {
	const movieFileId = await seedMovieFile("Heat");
	const seriesFileId = await seedSeriesFile();
	await seedDownload({ id: "dl-movie", mediaFileId: movieFileId, sizeBytes: 100 });
	await seedDownload({ id: "dl-series", mediaFileId: seriesFileId, sizeBytes: 200 });

	const movies = await get("/v1/me/downloads?type=movie&include=display");
	const series = await get("/v1/me/downloads?type=series&include=display");

	expect(movies.status).toBe(200);
	expect(movies.body.total).toBe(1);
	expect(movies.body.data).toHaveLength(1);
	expect(movies.body.data[0]).toMatchObject({
		id: "dl-movie",
		type: "movie",
		mediaType: "movie",
		title: "Heat",
		seasonNumber: null,
		episodeNumber: null,
		episodeTitle: null,
	});
	expect(series.status).toBe(200);
	expect(series.body.total).toBe(1);
	expect(series.body.data[0]).toMatchObject({
		id: "dl-series",
		type: "series",
		mediaType: "tv_show",
		title: "Show",
		seasonNumber: 1,
		episodeNumber: 1,
		episodeTitle: "Pilot",
	});
});

test("GET /v1/me/downloads returns the job core by default and adds its display fields only with include=display", async () => {
	const mediaFileId = await seedSeriesFile();
	await seedDownload({ id: "dl-series", mediaFileId });

	const core = await get("/v1/me/downloads");
	const withDisplay = await get("/v1/me/downloads?include=display");

	expect(core.status).toBe(200);
	expect(Object.keys(core.body.data[0] ?? {}).toSorted()).toEqual([
		"actions",
		"createdAt",
		"downloadUrl",
		"errorCode",
		"fileName",
		"id",
		"mediaFileId",
		"metadataId",
		"progressPercent",
		"quality",
		"sizeBytes",
		"status",
		"updatedAt",
	]);
	expect(withDisplay.status).toBe(200);
	expect(Object.keys(withDisplay.body.data[0] ?? {}).toSorted()).toEqual([
		"actions",
		"createdAt",
		"downloadUrl",
		"episodeNumber",
		"episodeTitle",
		"errorCode",
		"fileName",
		"id",
		"mediaFileId",
		"mediaType",
		"metadataId",
		"pinned",
		"progressPercent",
		"quality",
		"seasonNumber",
		"sizeBytes",
		"status",
		"title",
		"type",
		"updatedAt",
	]);
	const row = withDisplay.body.data[0];
	if (!row) throw new Error("The downloads list must answer the seeded job");
	expect({
		pinned: row.pinned,
		type: row.type,
		mediaType: row.mediaType,
		title: row.title,
		seasonNumber: row.seasonNumber,
		episodeNumber: row.episodeNumber,
		episodeTitle: row.episodeTitle,
	}).toEqual({
		pinned: false,
		type: "series",
		mediaType: "tv_show",
		title: "Show",
		seasonNumber: 1,
		episodeNumber: 1,
		episodeTitle: "Pilot",
	});
});

test("GET /v1/me/downloads refuses an unknown include name with validation.invalid_include", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId });

	const { status, body } = await get("/v1/me/downloads?include=secrets");

	expect(status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});

test("GET /v1/me/downloads sorts by title, size, status and file name on the server", async () => {
	const zulu = await seedMovieFile("Zulu", "movie-zulu");
	const alpha = await seedMovieFile("Alpha", "movie-alpha");
	const mike = await seedMovieFile("Mike", "movie-mike");
	await client().update(schema.mediaFiles).set({ fileName: "z.mp4" }).where(eq(schema.mediaFiles.id, zulu));
	await client().update(schema.mediaFiles).set({ fileName: "a.mp4" }).where(eq(schema.mediaFiles.id, alpha));
	await client().update(schema.mediaFiles).set({ fileName: "m.mp4" }).where(eq(schema.mediaFiles.id, mike));
	await seedDownload({ id: "dl-c", mediaFileId: zulu, status: "completed", sizeBytes: 300 });
	await seedDownload({ id: "dl-a", mediaFileId: alpha, status: "failed", sizeBytes: 100 });
	await seedDownload({ id: "dl-b", mediaFileId: mike, status: "pending", sizeBytes: 200 });

	const byTitle = await get("/v1/me/downloads?sortBy=title&sortOrder=asc");
	const bySize = await get("/v1/me/downloads?sortBy=size&sortOrder=desc");
	const byStatus = await get("/v1/me/downloads?sortBy=status&sortOrder=asc");
	const byFileName = await get("/v1/me/downloads?sortBy=fileName&sortOrder=asc");

	expect(byTitle.body.data.map((job) => job.id)).toEqual(["dl-a", "dl-b", "dl-c"]);
	expect(bySize.body.data.map((job) => job.id)).toEqual(["dl-c", "dl-b", "dl-a"]);
	expect(byStatus.body.data.map((job) => job.id)).toEqual(["dl-c", "dl-a", "dl-b"]);
	expect(byFileName.body.data.map((job) => job.id)).toEqual(["dl-a", "dl-b", "dl-c"]);
});

test("GET /v1/me/downloads breaks equal sort keys by id", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-b", mediaFileId, sizeBytes: 10, createdAt: at(1) });
	await seedDownload({ id: "dl-a", mediaFileId, sizeBytes: 10, createdAt: at(1) });

	const firstPage = await get("/v1/me/downloads?sortBy=size&sortOrder=asc&limit=1");
	const secondPage = await get("/v1/me/downloads?sortBy=size&sortOrder=asc&limit=1&page=2");

	expect(firstPage.body.data.map((job) => job.id)).toEqual(["dl-a"]);
	expect(secondPage.body.data.map((job) => job.id)).toEqual(["dl-b"]);
});

test("GET /v1/me/downloads searches titles, episode titles and file names", async () => {
	const movieFileId = await seedMovieFile("Heat");
	const seriesFileId = await seedSeriesFile();
	await seedDownload({ id: "dl-movie", mediaFileId: movieFileId, fileName: "heat-final.mp4" });
	await seedDownload({ id: "dl-series", mediaFileId: seriesFileId, fileName: "episode.mkv" });

	const byTitle = await get("/v1/me/downloads?q=Heat");
	const byEpisodeTitle = await get("/v1/me/downloads?q=Pilot");
	const byFile = await get("/v1/me/downloads?q=heat-final");

	expect(byTitle.body.data.map((job) => job.id)).toEqual(["dl-movie"]);
	expect(byEpisodeTitle.body.data.map((job) => job.id)).toEqual(["dl-series"]);
	expect(byFile.body.data.map((job) => job.id)).toEqual(["dl-movie"]);
});

test("GET /v1/me/downloads combines filters without leaking another profile's jobs", async () => {
	const mediaFileId = await seedMovieFile("Heat");
	await seedDownload({ id: "dl-own", mediaFileId, status: "completed", sizeBytes: 10 });
	await seedDownload({ id: "dl-foreign", mediaFileId, status: "completed", sizeBytes: 10, profileId: "profile-2" });
	await seedDownload({ id: "dl-active", mediaFileId, status: "pending", sizeBytes: 10 });

	const { body } = await get("/v1/me/downloads?status=completed&type=movie&sortBy=size&sortOrder=asc");

	expect(body).toMatchObject({ total: 1, totalPages: 1, hasMore: false });
	expect(body.data.map((job) => job.id)).toEqual(["dl-own"]);
});

test("GET /v1/me/downloads/auto-delete/preview reports the count and configured retention delay", async () => {
	systemSettingsStore.setRuntimeValue("downloads.autoDeleteWatchedDays", 14);
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-watched", mediaFileId, status: "completed" });
	await client()
		.insert(schema.playbackProgress)
		.values({
			profileId: "profile-1",
			mediaFileId,
			position: 100,
			duration: 100,
			completed: true,
			updatedAt: daysAgo(30),
		});

	const response = await app.handle(new Request("http://localhost/v1/me/downloads/auto-delete/preview", { headers: HEADERS }));
	const body = (await response.json()) as { count: number; retentionDays: number };

	expect(response.status).toBe(200);
	expect(body).toEqual({ count: 1, retentionDays: 14 });
});

test("POST /v1/me/downloads/:jobId/cancel answers 409 in the problem envelope for a completed job", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-completed", mediaFileId, status: "completed", sizeBytes: 5, fileName: "movie.mp4" });

	const response = await app.handle(
		new Request("http://localhost/v1/me/downloads/dl-completed/cancel", { method: "POST", headers: HEADERS }),
	);
	const body = (await response.json()) as ProblemEnvelope;

	expect(response.status).toBe(409);
	expect(response.headers.get("content-type")).toStartWith("application/problem+json");
	expect(body).toMatchObject({
		type: "https://reelvault.org/problems/completed_download_cancel",
		title: "Conflict",
		status: 409,
		detail: "The request conflicts with the current state of the resource.",
		instance: "/v1/me/downloads/dl-completed/cancel",
		statusCode: 409,
		code: "completed_download_cancel",
	});
});

test("the bulk download routes deletes each owned job in one bounded request", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId });
	await seedDownload({ id: "dl-2", mediaFileId });

	const { status, body } = await post("/v1/me/downloads/bulk-delete", { ids: ["dl-1", "dl-2"] });

	expect(status).toBe(200);
	expect(body.results).toEqual([
		{ id: "dl-1", status: "ok" },
		{ id: "dl-2", status: "ok" },
	]);
	expect(await client().select().from(schema.downloads)).toEqual([]);
});

test("the bulk download routes reports per-job failures without reversing successes", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-pending", mediaFileId, status: "pending" });
	await seedDownload({ id: "dl-completed", mediaFileId, status: "completed" });

	const { status, body } = await post("/v1/me/downloads/bulk-cancel", { ids: ["dl-pending", "dl-completed"] });

	expect(status).toBe(200);
	expect(body.results).toEqual([
		{ id: "dl-pending", status: "ok" },
		{ id: "dl-completed", status: "error", code: "completed_download_cancel" },
	]);
	expect(
		await client().select({ status: schema.downloads.status }).from(schema.downloads).where(eq(schema.downloads.id, "dl-pending")),
	).toEqual([{ status: "cancelled" }]);
	expect(
		await client().select({ status: schema.downloads.status }).from(schema.downloads).where(eq(schema.downloads.id, "dl-completed")),
	).toEqual([{ status: "completed" }]);
});

test("the bulk download routes retries a failed job through the per-item handler", async () => {
	const mediaFileId = await seedMovieFile();
	await client().update(schema.mediaFiles).set({ duration: 3600 }).where(eq(schema.mediaFiles.id, mediaFileId));
	await seedDownload({ id: "dl-failed", mediaFileId, status: "failed" });

	const { status, body } = await post("/v1/me/downloads/bulk-retry", { ids: ["dl-failed"] });

	expect(status).toBe(200);
	expect(body.results).toEqual([{ id: "dl-failed", status: "ok" }]);
	const rows = await client().select({ id: schema.downloads.id, mediaFileId: schema.downloads.mediaFileId }).from(schema.downloads);
	expect(rows.map((row) => row.mediaFileId)).toEqual([mediaFileId]);
	expect(rows.map((row) => row.id)).not.toContain("dl-failed");
});

test("POST /v1/me/downloads/bulk-delete refuses too many ids with a stable code", async () => {
	const tooMany = await post("/v1/me/downloads/bulk-delete", { ids: Array.from({ length: 51 }, (_, index) => `dl-${index}`) });

	expect(tooMany.status).toBe(400);
	expect(tooMany.body.code).toBe("downloads.bulk_too_many");
});

test("POST /v1/me/downloads/bulk-create with dryRun refuses a restricted profile a series above its ceiling", async () => {
	await assignKidsPolicy();
	await seedSmartSeries("show-r", "R");

	const response = await postForProfile(
		"/v1/me/downloads/bulk-create",
		{ scope: "next-episodes", dryRun: true, metadataId: "show-r", limit: 3 },
		"profile-1",
	);
	const body = (await response.json()) as ProblemEnvelope;

	expect(response.status).toBe(404);
	expect(body.code).toBe("entity.not_found");
	expect(JSON.stringify(body).includes("ep-show-r-1")).toBe(false);
	expect(JSON.stringify(body).includes("file-show-r-1")).toBe(false);
});

test("POST /v1/me/downloads/bulk-create with dryRun returns the full plan to a restricted profile within its ceiling", async () => {
	await assignKidsPolicy();
	await seedSmartSeries("show-g", "G");

	const response = await postForProfile(
		"/v1/me/downloads/bulk-create",
		{ scope: "next-episodes", dryRun: true, metadataId: "show-g", limit: 3 },
		"profile-1",
	);
	const body = (await response.json()) as SmartPlanBody;

	expect(response.status).toBe(200);
	expect(body).toMatchObject({ metadataId: "show-g", total: 3, downloaded: 0, remaining: 3, progress: "0/3" });
	expect(body.queue.map((item) => item.episodeId)).toEqual(["ep-show-g-1", "ep-show-g-2", "ep-show-g-3"]);
	expect(body.queue.map((item) => item.mediaFileId)).toEqual(["file-show-g-1", "file-show-g-2", "file-show-g-3"]);
});

test("POST /v1/me/downloads/bulk-create with dryRun returns the full plan to an unrestricted profile", async () => {
	await seedSmartSeries("show-r", "R");

	const response = await postForProfile(
		"/v1/me/downloads/bulk-create",
		{ scope: "next-episodes", dryRun: true, metadataId: "show-r", limit: 3 },
		"profile-2",
	);
	const body = (await response.json()) as SmartPlanBody;

	expect(response.status).toBe(200);
	expect(body).toMatchObject({ metadataId: "show-r", total: 3, downloaded: 0, remaining: 3, progress: "0/3" });
	expect(body.queue.map((item) => item.episodeId)).toEqual(["ep-show-r-1", "ep-show-r-2", "ep-show-r-3"]);
	expect(body.queue.map((item) => item.mediaFileId)).toEqual(["file-show-r-1", "file-show-r-2", "file-show-r-3"]);
});

test("GET /v1/me/downloads/plan returns the next-episodes plan without queueing", async () => {
	await seedSmartSeries("show-p", "P");

	const response = await app.handle(
		new Request("http://localhost/v1/me/downloads/plan?metadataId=show-p&count=3", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-2" },
		}),
	);
	const body = (await response.json()) as SmartPlanBody;

	expect(response.status).toBe(200);
	expect(body).toMatchObject({ metadataId: "show-p", total: 3, downloaded: 0, remaining: 3, progress: "0/3" });
	expect(body.queue.map((item) => item.episodeId)).toEqual(["ep-show-p-1", "ep-show-p-2", "ep-show-p-3"]);
});

test("POST /v1/me/downloads/bulk-create with dryRun refuses a downloads-blocked profile", async () => {
	await assignDownloadsBlockedPolicy();
	await seedSmartSeries("show-g", "G");

	const response = await postForProfile(
		"/v1/me/downloads/bulk-create",
		{ scope: "next-episodes", dryRun: true, metadataId: "show-g", limit: 3 },
		"profile-1",
	);
	const body = (await response.json()) as ProblemEnvelope;

	expect(response.status).toBe(403);
	expect(body.code).toBe("profile.downloads_blocked");
	expect(JSON.stringify(body).includes("ep-show-g-1")).toBe(false);
	expect(JSON.stringify(body).includes("file-show-g-1")).toBe(false);
});

test("POST /v1/me/downloads/bulk-create with season scope queues every episode of the season", async () => {
	await seedSmartSeries("show-g", "G");

	const { status, body } = await post("/v1/me/downloads/bulk-create", { scope: "season", seasonId: "season-show-g" });

	expect(status).toBe(200);
	expect(body.results).toEqual([
		{ id: "ep-show-g-1", status: "ok" },
		{ id: "ep-show-g-2", status: "ok" },
		{ id: "ep-show-g-3", status: "ok" },
	]);
	expect(
		(await client().select({ mediaFileId: schema.downloads.mediaFileId }).from(schema.downloads)).map((row) => row.mediaFileId).toSorted(),
	).toEqual(["file-show-g-1", "file-show-g-2", "file-show-g-3"]);
});

test("POST /v1/me/downloads/bulk-create with season scope reports each episode of a rating-hidden series as not found", async () => {
	await assignKidsPolicy();
	await seedSmartSeries("show-r", "R");

	const { status, body } = await post("/v1/me/downloads/bulk-create", { scope: "season", seasonId: "season-show-r" });

	expect(status).toBe(200);
	expect(body.results).toEqual([
		{ id: "ep-show-r-1", status: "error", code: "entity.not_found" },
		{ id: "ep-show-r-2", status: "error", code: "entity.not_found" },
		{ id: "ep-show-r-3", status: "error", code: "entity.not_found" },
	]);
	expect(await client().select().from(schema.downloads)).toEqual([]);
});

test("POST /v1/me/downloads/bulk-create with season scope queues every episode of a series within the restricted ceiling", async () => {
	await assignKidsPolicy();
	await seedSmartSeries("show-g", "G");

	const { status, body } = await post("/v1/me/downloads/bulk-create", { scope: "season", seasonId: "season-show-g" });

	expect(status).toBe(200);
	expect(body.results).toEqual([
		{ id: "ep-show-g-1", status: "ok" },
		{ id: "ep-show-g-2", status: "ok" },
		{ id: "ep-show-g-3", status: "ok" },
	]);
	expect(
		(await client().select({ mediaFileId: schema.downloads.mediaFileId }).from(schema.downloads)).map((row) => row.mediaFileId).toSorted(),
	).toEqual(["file-show-g-1", "file-show-g-2", "file-show-g-3"]);
});

test("POST /v1/me/downloads/bulk-create refuses a restricted profile a series above its ceiling without a plan", async () => {
	await assignKidsPolicy();
	await seedSmartSeries("show-r", "R");

	const { status, body } = await post("/v1/me/downloads/bulk-create", {
		scope: "next-episodes",
		dryRun: false,
		metadataId: "show-r",
		limit: 3,
	});

	expect(status).toBe(404);
	expect(body.code).toBe("entity.not_found");
	expect(JSON.stringify(body).includes("ep-show-r-1")).toBe(false);
	expect(JSON.stringify(body).includes("file-show-r-1")).toBe(false);
	expect(await client().select().from(schema.downloads)).toEqual([]);
});

test("GET /v1/me/downloads/auto-delete/preview counts only the requesting profile", async () => {
	systemSettingsStore.setRuntimeValue("downloads.autoDeleteWatchedDays", 14);
	const ownFile = await seedMovieFile("Own", "movie-own");
	const otherFileA = await seedMovieFile("Other A", "movie-other-a");
	const otherFileB = await seedMovieFile("Other B", "movie-other-b");
	await seedDownload({ id: "dl-own", mediaFileId: ownFile });
	await seedDownload({ id: "dl-other-a", mediaFileId: otherFileA, profileId: "profile-2" });
	await seedDownload({ id: "dl-other-b", mediaFileId: otherFileB, profileId: "profile-2" });
	await client()
		.insert(schema.playbackProgress)
		.values([
			{ profileId: "profile-1", mediaFileId: ownFile, position: 100, duration: 100, completed: true, updatedAt: daysAgo(30) },
			{ profileId: "profile-2", mediaFileId: otherFileA, position: 100, duration: 100, completed: true, updatedAt: daysAgo(30) },
			{ profileId: "profile-2", mediaFileId: otherFileB, position: 100, duration: 100, completed: true, updatedAt: daysAgo(30) },
		]);

	const ownResponse = await getForProfile("/v1/me/downloads/auto-delete/preview", "profile-1");
	const otherResponse = await getForProfile("/v1/me/downloads/auto-delete/preview", "profile-2");

	expect(ownResponse.status).toBe(200);
	expect(await ownResponse.json()).toEqual({ count: 1, retentionDays: 14 });
	expect(otherResponse.status).toBe(200);
	expect(await otherResponse.json()).toEqual({ count: 2, retentionDays: 14 });
});

test("GET /v1/me/downloads hides downloads above the profile ceiling from the page, its totals and its display fields", async () => {
	await assignKidsPolicy();
	const allowedFileId = await seedRatedMovieFile("Allowed G", "movie-g", "G");
	const restrictedFileId = await seedRatedMovieFile("Restricted R", "movie-r", "R");
	const unratedFileId = await seedRatedMovieFile("Unrated", "movie-unrated", "");
	await seedDownload({ id: "dl-g", mediaFileId: allowedFileId, createdAt: at(1) });
	await seedDownload({ id: "dl-r", mediaFileId: restrictedFileId, createdAt: at(2), fileName: "restricted.mp4" });
	await seedDownload({ id: "dl-unrated", mediaFileId: unratedFileId, createdAt: at(3) });

	const page = await get("/v1/me/downloads?limit=1");
	const withDisplay = await get("/v1/me/downloads?include=display");

	expect(page.status).toBe(200);
	expect(page.body).toMatchObject({ total: 1, totalPages: 1, hasMore: false });
	expect(page.body.data.map((job) => job.id)).toEqual(["dl-g"]);
	expect(withDisplay.body.total).toBe(1);
	expect(withDisplay.body.data).toHaveLength(1);
	expect(withDisplay.body.data[0]).toMatchObject({ id: "dl-g", title: "Allowed G" });
});

test("GET /v1/me/downloads never surfaces a hidden title through search or the title sort", async () => {
	await assignKidsPolicy();
	const allowedFileId = await seedRatedMovieFile("Allowed G", "movie-g", "G");
	const restrictedFileId = await seedRatedMovieFile("Restricted R", "movie-r", "R");
	await seedDownload({ id: "dl-g", mediaFileId: allowedFileId });
	await seedDownload({ id: "dl-r", mediaFileId: restrictedFileId, fileName: "restricted.mp4" });

	const byTitle = await get("/v1/me/downloads?q=Restricted");
	const byFileName = await get("/v1/me/downloads?q=restricted.mp4");
	const bySort = await get("/v1/me/downloads?sortBy=title&sortOrder=desc");

	expect(byTitle.body).toMatchObject({ total: 0, totalPages: 0 });
	expect(byTitle.body.data).toEqual([]);
	expect(byFileName.body).toMatchObject({ total: 0 });
	expect(byFileName.body.data).toEqual([]);
	expect(bySort.body.data.map((job) => job.id)).toEqual(["dl-g"]);
});

test("GET /v1/me/downloads/:jobId answers a hidden title exactly like a missing job and keeps an allowed one readable", async () => {
	await assignKidsPolicy();
	const allowedFileId = await seedRatedMovieFile("Allowed G", "movie-g", "G");
	const restrictedFileId = await seedRatedMovieFile("Restricted R", "movie-r", "R");
	await seedDownload({ id: "dl-g", mediaFileId: allowedFileId });
	await seedDownload({ id: "dl-r", mediaFileId: restrictedFileId });

	const allowed = await app.handle(new Request("http://localhost/v1/me/downloads/dl-g?include=display", { headers: HEADERS }));
	const restricted = await app.handle(new Request("http://localhost/v1/me/downloads/dl-r?include=display", { headers: HEADERS }));
	const missing = await app.handle(new Request("http://localhost/v1/me/downloads/dl-missing?include=display", { headers: HEADERS }));

	expect(allowed.status).toBe(200);
	expect(await allowed.json()).toMatchObject({ id: "dl-g", title: "Allowed G" });
	expect(restricted.status).toBe(404);
	expect(await restricted.json()).toMatchObject({ code: "downloads.not_found" });
	expect(missing.status).toBe(404);
	expect(await missing.json()).toMatchObject({ code: "downloads.not_found" });
});

test("GET /v1/me/downloads/:jobId/file refuses a download whose title sits above the profile ceiling", async () => {
	await assignKidsPolicy();
	const restrictedFileId = await seedRatedMovieFile("Restricted R", "movie-r", "R");
	await seedDownload({ id: "dl-r", mediaFileId: restrictedFileId, status: "completed", fileName: "Restricted.mp4" });
	mkdirSync(join(serverConfig.paths.downloads, "dl-r"), { recursive: true });
	writeFileSync(join(serverConfig.paths.downloads, "dl-r", "Restricted.mp4"), "mp4-bytes");

	const response = await app.handle(new Request("http://localhost/v1/me/downloads/dl-r/file", { headers: HEADERS }));
	const body = (await response.json()) as ProblemEnvelope;

	expect(response.status).toBe(404);
	expect(body.code).toBe("entity.not_found");
});

test("delete, cancel and pin stay reachable for a download above the profile ceiling", async () => {
	await assignKidsPolicy();
	const restrictedFileId = await seedRatedMovieFile("Restricted R", "movie-r", "R");
	await seedDownload({ id: "dl-r-pinned", mediaFileId: restrictedFileId, status: "failed" });
	await seedDownload({ id: "dl-r-cancel", mediaFileId: restrictedFileId, status: "pending" });

	const pin = await app.handle(
		new Request("http://localhost/v1/me/downloads/dl-r-pinned/pin", {
			method: "PUT",
			headers: { ...HEADERS, "content-type": "application/json" },
			body: JSON.stringify({ pinned: true }),
		}),
	);

	expect(pin.status).toBe(200);
	expect(await pin.json()).toEqual({ success: true, pinned: true });

	const cancel = await app.handle(new Request("http://localhost/v1/me/downloads/dl-r-cancel/cancel", { method: "POST", headers: HEADERS }));
	expect(cancel.status).toBe(200);

	const removed = await app.handle(new Request("http://localhost/v1/me/downloads/dl-r-pinned", { method: "DELETE", headers: HEADERS }));
	expect(removed.status).toBe(204);
});

test("an unrestricted downloads list keeps its current read count", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId });

	await get("/v1/me/downloads");
	const findProfilePage = spyOn(downloadsRepository, "findProfilePage");
	const storageUsed = spyOn(downloadsRepository, "storageUsedByProfile");
	try {
		const { status, body } = await get("/v1/me/downloads");

		expect(status).toBe(200);
		expect(body.data.map((job) => job.id)).toEqual(["dl-1"]);
		expect(findProfilePage.mock.calls).toHaveLength(1);
		expect(findProfilePage.mock.calls[0]?.[0]).not.toHaveProperty("contentRatingPolicy");
		expect(storageUsed.mock.calls).toEqual([["profile-1"]]);
	} finally {
		findProfilePage.mockRestore();
		storageUsed.mockRestore();
	}
});

test("GET /v1/me/downloads/:jobId answers the title fields with include=display", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-display", mediaFileId });

	const response = await app.handle(new Request("http://localhost/v1/me/downloads/dl-display?include=display", { headers: HEADERS }));
	const body = (await response.json()) as { title?: string; pinned?: boolean };

	expect(response.status).toBe(200);
	expect(body.title).toEqual(expect.any(String));
	expect(body.pinned).toBe(false);
});
