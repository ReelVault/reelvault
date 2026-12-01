import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/rate-limit.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile, insertSeriesEpisode } from "../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertProfiles, insertVerifiedUser } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { downloadsRoutes } from "./downloads.routes";

interface DownloadsPage {
	data: Array<{
		id: string;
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
	results: Array<{ id: string; ok: boolean; code?: string }>;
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

async function seedSeriesFile(): Promise<string> {
	const { episodeId } = await insertSeriesEpisode(client(), null);
	const [file] = await client()
		.select({ id: schema.mediaFiles.id })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.episodeId, episodeId));
	if (!file) throw new Error("The series fixture must insert an episode file");

	return file.id;
}

test("GET /v1/downloads/:jobId/file refuses a profile whose policy blocks downloads", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId });
	await insertProfilePolicies(client(), { id: "policy-blocked", name: "Blocked", rules: { "downloads.block": true } });
	await client().update(schema.profiles).set({ policyId: "policy-blocked" }).where(eq(schema.profiles.id, "profile-1"));

	const response = await app.handle(new Request("http://localhost/v1/downloads/dl-1/file", { headers: HEADERS }));

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "profile.downloads_blocked" });
});

test("GET /v1/downloads pages with the default limit and reports the page envelope", async () => {
	systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 1000);
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId, createdAt: at(1) });

	const { status, body } = await get("/v1/downloads");

	expect(status).toBe(200);
	expect(body).toMatchObject({ page: 1, limit: 20, total: 1, totalPages: 1, hasMore: false });
	expect(body.data.map((job) => job.id)).toEqual(["dl-1"]);
	expect(body.quota).toEqual({ usedBytes: 0, maxBytes: 1000 });
});

test("GET /v1/downloads slices a page from the server with literal page counters", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-old", mediaFileId, createdAt: at(1) });
	await seedDownload({ id: "dl-middle", mediaFileId, createdAt: at(2) });
	await seedDownload({ id: "dl-new", mediaFileId, createdAt: at(3) });

	const { status, body } = await get("/v1/downloads?page=2&limit=2");

	expect(status).toBe(200);
	expect(body).toMatchObject({ page: 2, limit: 2, total: 3, totalPages: 2, hasMore: false });
	expect(body.data.map((job) => job.id)).toEqual(["dl-old"]);
});

test("GET /v1/downloads hasMore stays true before the last page", async () => {
	const mediaFileId = await seedMovieFile();
	for (const day of [1, 2, 3]) await seedDownload({ id: `dl-${day}`, mediaFileId, createdAt: at(day) });

	const { body } = await get("/v1/downloads?page=1&limit=2");

	expect(body).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2, hasMore: true });
});

test("GET /v1/downloads caps an oversized limit at 100", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId });

	const atMax = await get("/v1/downloads?limit=100");
	const overMax = await get("/v1/downloads?limit=101");

	expect(atMax.status).toBe(200);
	expect(atMax.body.limit).toBe(100);
	expect(overMax.status).toBe(200);
	expect(overMax.body.limit).toBe(100);
});

test("GET /v1/downloads filters by status in SQL", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-pending", mediaFileId, status: "pending" });
	await seedDownload({ id: "dl-completed", mediaFileId, status: "completed" });

	const { body } = await get("/v1/downloads?status=pending");

	expect(body).toMatchObject({ total: 1, totalPages: 1 });
	expect(body.data.map((job) => job.id)).toEqual(["dl-pending"]);
});

test("GET /v1/downloads splits movies and series with their display fields", async () => {
	const movieFileId = await seedMovieFile("Heat");
	const seriesFileId = await seedSeriesFile();
	await seedDownload({ id: "dl-movie", mediaFileId: movieFileId, sizeBytes: 100 });
	await seedDownload({ id: "dl-series", mediaFileId: seriesFileId, sizeBytes: 200 });

	const movies = await get("/v1/downloads?type=movie");
	const series = await get("/v1/downloads?type=series");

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

test("GET /v1/downloads sorts by title, size, status and file name on the server", async () => {
	const zulu = await seedMovieFile("Zulu", "movie-zulu");
	const alpha = await seedMovieFile("Alpha", "movie-alpha");
	const mike = await seedMovieFile("Mike", "movie-mike");
	await client().update(schema.mediaFiles).set({ fileName: "z.mp4" }).where(eq(schema.mediaFiles.id, zulu));
	await client().update(schema.mediaFiles).set({ fileName: "a.mp4" }).where(eq(schema.mediaFiles.id, alpha));
	await client().update(schema.mediaFiles).set({ fileName: "m.mp4" }).where(eq(schema.mediaFiles.id, mike));
	await seedDownload({ id: "dl-c", mediaFileId: zulu, status: "completed", sizeBytes: 300 });
	await seedDownload({ id: "dl-a", mediaFileId: alpha, status: "failed", sizeBytes: 100 });
	await seedDownload({ id: "dl-b", mediaFileId: mike, status: "pending", sizeBytes: 200 });

	const byTitle = await get("/v1/downloads?sortBy=title&sortOrder=asc");
	const bySize = await get("/v1/downloads?sortBy=size&sortOrder=desc");
	const byStatus = await get("/v1/downloads?sortBy=status&sortOrder=asc");
	const byFileName = await get("/v1/downloads?sortBy=fileName&sortOrder=asc");

	expect(byTitle.body.data.map((job) => job.id)).toEqual(["dl-a", "dl-b", "dl-c"]);
	expect(bySize.body.data.map((job) => job.id)).toEqual(["dl-c", "dl-b", "dl-a"]);
	expect(byStatus.body.data.map((job) => job.id)).toEqual(["dl-c", "dl-a", "dl-b"]);
	expect(byFileName.body.data.map((job) => job.id)).toEqual(["dl-a", "dl-b", "dl-c"]);
});

test("GET /v1/downloads breaks equal sort keys by id", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-b", mediaFileId, sizeBytes: 10, createdAt: at(1) });
	await seedDownload({ id: "dl-a", mediaFileId, sizeBytes: 10, createdAt: at(1) });

	const firstPage = await get("/v1/downloads?sortBy=size&sortOrder=asc&limit=1");
	const secondPage = await get("/v1/downloads?sortBy=size&sortOrder=asc&limit=1&page=2");

	expect(firstPage.body.data.map((job) => job.id)).toEqual(["dl-a"]);
	expect(secondPage.body.data.map((job) => job.id)).toEqual(["dl-b"]);
});

test("GET /v1/downloads searches titles, episode titles and file names", async () => {
	const movieFileId = await seedMovieFile("Heat");
	const seriesFileId = await seedSeriesFile();
	await seedDownload({ id: "dl-movie", mediaFileId: movieFileId, fileName: "heat-final.mp4" });
	await seedDownload({ id: "dl-series", mediaFileId: seriesFileId, fileName: "episode.mkv" });

	const byTitle = await get("/v1/downloads?q=Heat");
	const byEpisodeTitle = await get("/v1/downloads?q=Pilot");
	const byFile = await get("/v1/downloads?q=heat-final");

	expect(byTitle.body.data.map((job) => job.id)).toEqual(["dl-movie"]);
	expect(byEpisodeTitle.body.data.map((job) => job.id)).toEqual(["dl-series"]);
	expect(byFile.body.data.map((job) => job.id)).toEqual(["dl-movie"]);
});

test("GET /v1/downloads combines filters without leaking another profile's jobs", async () => {
	const mediaFileId = await seedMovieFile("Heat");
	await seedDownload({ id: "dl-own", mediaFileId, status: "completed", sizeBytes: 10 });
	await seedDownload({ id: "dl-foreign", mediaFileId, status: "completed", sizeBytes: 10, profileId: "profile-2" });
	await seedDownload({ id: "dl-active", mediaFileId, status: "pending", sizeBytes: 10 });

	const { body } = await get("/v1/downloads?status=completed&type=movie&sortBy=size&sortOrder=asc");

	expect(body).toMatchObject({ total: 1, totalPages: 1, hasMore: false });
	expect(body.data.map((job) => job.id)).toEqual(["dl-own"]);
});

test("GET /v1/downloads/auto-delete/preview reports the count and configured retention delay", async () => {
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

	const response = await app.handle(new Request("http://localhost/v1/downloads/auto-delete/preview", { headers: HEADERS }));
	const body = (await response.json()) as { count: number; retentionDays: number };

	expect(response.status).toBe(200);
	expect(body).toEqual({ count: 1, retentionDays: 14 });
});

test("POST /v1/downloads/bulk deletes each owned job in one bounded request", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-1", mediaFileId });
	await seedDownload({ id: "dl-2", mediaFileId });

	const { status, body } = await post("/v1/downloads/bulk", { action: "delete", jobIds: ["dl-1", "dl-2"] });

	expect(status).toBe(200);
	expect(body.results).toEqual([
		{ id: "dl-1", ok: true },
		{ id: "dl-2", ok: true },
	]);
	expect(await client().select().from(schema.downloads)).toEqual([]);
});

test("POST /v1/downloads/bulk reports per-job failures without reversing successes", async () => {
	const mediaFileId = await seedMovieFile();
	await seedDownload({ id: "dl-pending", mediaFileId, status: "pending" });
	await seedDownload({ id: "dl-completed", mediaFileId, status: "completed" });

	const { status, body } = await post("/v1/downloads/bulk", { action: "cancel", jobIds: ["dl-pending", "dl-completed"] });

	expect(status).toBe(200);
	expect(body.results).toEqual([
		{ id: "dl-pending", ok: true },
		{ id: "dl-completed", ok: false, code: "completed_download_cancel" },
	]);
	expect(
		await client().select({ status: schema.downloads.status }).from(schema.downloads).where(eq(schema.downloads.id, "dl-pending")),
	).toEqual([{ status: "cancelled" }]);
	expect(
		await client().select({ status: schema.downloads.status }).from(schema.downloads).where(eq(schema.downloads.id, "dl-completed")),
	).toEqual([{ status: "completed" }]);
});

test("POST /v1/downloads/bulk retries a failed job through the per-item handler", async () => {
	const mediaFileId = await seedMovieFile();
	await client().update(schema.mediaFiles).set({ duration: 3600 }).where(eq(schema.mediaFiles.id, mediaFileId));
	await seedDownload({ id: "dl-failed", mediaFileId, status: "failed" });

	const { status, body } = await post("/v1/downloads/bulk", { action: "retry", jobIds: ["dl-failed"] });

	expect(status).toBe(200);
	expect(body.results).toEqual([{ id: "dl-failed", ok: true }]);
	const rows = await client().select({ id: schema.downloads.id, mediaFileId: schema.downloads.mediaFileId }).from(schema.downloads);
	expect(rows.map((row) => row.mediaFileId)).toEqual([mediaFileId]);
	expect(rows.map((row) => row.id)).not.toContain("dl-failed");
});

test("POST /v1/downloads/bulk refuses an unknown action and too many ids with stable codes", async () => {
	const unknown = await post("/v1/downloads/bulk", { action: "pause", jobIds: ["dl-1"] });
	const tooMany = await post("/v1/downloads/bulk", { action: "delete", jobIds: Array.from({ length: 51 }, (_, index) => `dl-${index}`) });

	expect(unknown.status).toBe(400);
	expect(unknown.body.code).toBe("downloads.bulk_unknown_action");
	expect(tooMany.status).toBe(400);
	expect(tooMany.body.code).toBe("downloads.bulk_too_many");
});
