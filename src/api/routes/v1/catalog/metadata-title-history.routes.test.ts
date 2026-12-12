import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets, rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";
import { meRoutes } from "@/api/routes/v1/users/me.routes";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile, insertSeriesEpisode } from "../../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertProfiles,
	insertUsers,
	insertWatchedHistory,
	selectAdminAuditLogs,
	selectWatchedHistory,
	updateMediaFileDuration,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRoutes } from "./metadata.routes";

const app = new Elysia({ prefix: "/v1" })
	.use(domainErrorsMiddleware)
	.use(rateLimitMiddleware)
	.use(responseCacheMiddleware)
	.use(metadataRoutes)
	.use(meRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

interface HistoryEntry {
	id: string;
	source: string;
	watchedAt: string;
	position: number | null;
	duration: number | null;
	completed: boolean;
	season: number | null;
	episode: number | null;
}

interface HistoryResponse {
	page: number;
	limit: number;
	total: number;
	totalPages: number;
	hasMore: boolean;
	data: HistoryEntry[];
	playCount: number;
	firstPlayedAt: string | null;
	lastPlayedAt: string | null;
	code?: string;
}

let movieFile: string;
let otherFile: string;

async function get(path: string, profileId = "profile-1"): Promise<{ status: number; body: HistoryResponse }> {
	const response = await app.handle(
		new Request(`http://localhost${path}`, {
			headers: { authorization: "Bearer test", "x-profile-id": profileId },
		}),
	);

	return { status: response.status, body: (await response.json()) as HistoryResponse };
}

async function write(method: "POST" | "DELETE", path: string, body?: object, profileId = "profile-1") {
	const response = await app.handle(
		new Request(`http://localhost${path}`, {
			method,
			headers: {
				authorization: "Bearer test",
				"x-profile-id": profileId,
				...(body ? { "content-type": "application/json" } : {}),
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		}),
	);

	const text = await response.text();

	return { status: response.status, body: (text === "" ? null : JSON.parse(text)) as { success?: boolean; code?: string } | null };
}

beforeEach(async () => {
	clearRateLimitBuckets();
	invalidateResponseBodies();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
	await insertUsers(client(), [
		{ id: "user-1", name: "Ada", email: "ada@example.com", emailVerified: true },
		{ id: "user-2", name: "Bob", email: "bob@example.com", emailVerified: true },
	]);
	await insertProfiles(client(), [
		{ id: "profile-1", userId: "user-1", name: "Main" },
		{ id: "profile-2", userId: "user-2", name: "Other" },
	]);
	movieFile = await insertMovieMediaFile(client(), "/media/movie-a.mkv", "movie-a");
	otherFile = await insertMovieMediaFile(client(), "/media/movie-b.mkv", "movie-b");
	await updateMediaFileDuration(client(), movieFile, 600);
	await insertWatchedHistory(client(), [
		{
			id: "h-old",
			profileId: "profile-1",
			mediaFileId: movieFile,
			watchedAt: new Date("2025-01-02T10:00:00.000Z"),
			durationWatched: 600,
			isFullWatch: true,
		},
		{
			id: "h-mid",
			profileId: "profile-1",
			mediaFileId: movieFile,
			watchedAt: new Date("2025-03-05T20:00:00.000Z"),
			durationWatched: 0,
			isFullWatch: false,
		},
		{
			id: "h-theirs",
			profileId: "profile-2",
			mediaFileId: movieFile,
			watchedAt: new Date("2025-04-01T00:00:00.000Z"),
			durationWatched: 600,
			isFullWatch: true,
		},
		{
			id: "h-other-title",
			profileId: "profile-1",
			mediaFileId: otherFile,
			watchedAt: new Date("2025-02-01T00:00:00.000Z"),
			durationWatched: 300,
			isFullWatch: true,
		},
	]);
	await client()
		.insert(schema.playbackEvents)
		.values({
			id: "e-stop",
			profileId: "profile-1",
			mediaFileId: movieFile,
			metadataId: "movie-a",
			sessionId: "session-1",
			eventKind: "stop",
			position: 90,
			duration: 600,
			createdAt: new Date("2025-05-01T12:00:00.000Z"),
		});
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	clearRateLimitBuckets();
	invalidateResponseBodies();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
});

function signIn(userId = "user-1"): void {
	stubs.push(stubSignedInSession(userId));
}

test("lists one profile's viewings of a title newest first with literal row values", async () => {
	signIn();

	const { status, body } = await get("/v1/metadata/movie-a/history");

	expect(status).toBe(200);
	expect(body.page).toBe(1);
	expect(body.limit).toBe(20);
	expect(body.data).toEqual([
		{
			id: "e-stop",
			source: "event",
			watchedAt: "2025-05-01T12:00:00.000Z",
			position: 90,
			duration: 600,
			completed: false,
			season: null,
			episode: null,
		},
		{
			id: "h-mid",
			source: "history",
			watchedAt: "2025-03-05T20:00:00.000Z",
			position: 0,
			duration: 600,
			completed: false,
			season: null,
			episode: null,
		},
		{
			id: "h-old",
			source: "history",
			watchedAt: "2025-01-02T10:00:00.000Z",
			position: 600,
			duration: 600,
			completed: true,
			season: null,
			episode: null,
		},
	]);
});

test("reports play count and first and last played across both history and events", async () => {
	signIn();

	const { body } = await get("/v1/metadata/movie-a/history");

	expect(body.playCount).toBe(3);
	expect(body.total).toBe(3);
	expect(body.totalPages).toBe(1);
	expect(body.hasMore).toBe(false);
	expect(body.firstPlayedAt).toBe("2025-01-02T10:00:00.000Z");
	expect(body.lastPlayedAt).toBe("2025-05-01T12:00:00.000Z");
});

test("filters by inclusive dates and pages with a bounded limit", async () => {
	signIn();

	const filtered = await get("/v1/metadata/movie-a/history?from=2025-03-01T00:00:00.000Z&to=2025-04-30T00:00:00.000Z");
	const pageTwo = await get("/v1/metadata/movie-a/history?page=2&limit=1");
	const capped = await get("/v1/metadata/movie-a/history?limit=999");

	expect(filtered.body.data.map((row) => row.id)).toEqual(["h-mid"]);
	expect(filtered.body.playCount).toBe(1);
	expect(filtered.body.firstPlayedAt).toBe("2025-03-05T20:00:00.000Z");
	expect(filtered.body.lastPlayedAt).toBe("2025-03-05T20:00:00.000Z");
	expect(pageTwo.body.data.map((row) => row.id)).toEqual(["h-mid"]);
	expect(pageTwo.body.page).toBe(2);
	expect(pageTwo.body.totalPages).toBe(3);
	expect(pageTwo.body.hasMore).toBe(true);
	expect(capped.body.limit).toBe(50);
});

test("includes viewings later on a date-only to bound", async () => {
	signIn();

	const { status, body } = await get("/v1/metadata/movie-a/history?from=2025-03-05&to=2025-03-05");

	expect(status).toBe(200);
	expect(body.data.map((row) => row.id)).toEqual(["h-mid"]);
	expect(body.playCount).toBe(1);
});

test("rejects an invalid title history date bound with a stable code", async () => {
	signIn();

	const { status, body } = await get("/v1/metadata/movie-a/history?from=not-a-date");

	expect(status).toBe(400);
	expect(body.code).toBe("history.title.invalid_date");
});

test("ignores title-level profile and user overrides in the query string", async () => {
	signIn("user-2");

	const { status, body } = await get("/v1/metadata/movie-a/history?profileId=profile-1&userId=user-1", "profile-2");

	expect(status).toBe(200);
	expect(body.data.map((row) => row.id)).toEqual(["h-theirs"]);
	expect(body.playCount).toBe(1);
});

test("folds episode viewings into the title unless episodes are requested", async () => {
	signIn();
	const { episodeId } = await insertSeriesEpisode(client(), null);
	const [episodeFile] = await client()
		.select({ id: schema.mediaFiles.id })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.episodeId, episodeId));
	await insertWatchedHistory(client(), {
		id: "h-episode",
		profileId: "profile-1",
		mediaFileId: episodeFile?.id ?? "missing",
		watchedAt: new Date("2025-06-01T00:00:00.000Z"),
		durationWatched: 1200,
		isFullWatch: true,
	});

	const folded = await get("/v1/metadata/show-1/history");
	const detailed = await get("/v1/metadata/show-1/history?includeEpisodes=true");

	expect(folded.body.playCount).toBe(1);
	expect(folded.body.data[0]).toMatchObject({ id: "h-episode", season: null, episode: null });
	expect(detailed.body.data[0]).toMatchObject({ id: "h-episode", season: 1, episode: 1 });
});

test("records a manual viewing with the date and audits the durable row", async () => {
	signIn();
	const watchedAt = "2025-06-10T09:00:00.000Z";

	const writeResult = await write("POST", "/v1/metadata/movie-a/history", { mediaFileId: movieFile, watchedAt });
	await Bun.sleep(0);
	const rows = await selectWatchedHistory(client());
	const audit = await selectAdminAuditLogs(client());
	const created = rows.find((row) => row.watchedAt.toISOString() === watchedAt);

	expect(writeResult).toEqual({ status: 200, body: { success: true } });
	expect(created).toMatchObject({
		profileId: "profile-1",
		mediaFileId: movieFile,
		durationWatched: 600,
		isFullWatch: true,
	});
	expect(audit).toHaveLength(1);
	expect(audit[0]).toMatchObject({ action: "create", resourceType: "watched_history", resourceId: created?.id });
	expect(JSON.parse(audit[0]?.afterJson ?? "null")).toMatchObject({ metadataId: "movie-a", watchedAt });
});

test("concurrent identical manual viewings add one row and one audit entry", async () => {
	signIn();
	const body = { mediaFileId: movieFile, watchedAt: "2025-07-04T12:00:00.000Z" };

	const results = await Promise.all([
		write("POST", "/v1/metadata/movie-a/history", body),
		write("POST", "/v1/metadata/movie-a/history", body),
	]);
	await Bun.sleep(0);
	const rows = await selectWatchedHistory(client());
	const audit = await selectAdminAuditLogs(client());

	expect(results).toEqual([
		{ status: 200, body: { success: true } },
		{ status: 200, body: { success: true } },
	]);
	expect(rows.filter((row) => row.watchedAt.toISOString().startsWith("2025-07-04"))).toHaveLength(1);
	expect(audit).toHaveLength(1);
});

test("records a manual viewing by episode alone on a series", async () => {
	signIn();
	const { episodeId } = await insertSeriesEpisode(client(), null);
	const [episodeFile] = await client()
		.select({ id: schema.mediaFiles.id })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.episodeId, episodeId));
	const watchedAt = "2025-07-09T18:00:00.000Z";

	const result = await write("POST", "/v1/metadata/show-1/history", { episodeId, watchedAt });
	const rows = await selectWatchedHistory(client());
	const created = rows.find((row) => row.watchedAt.toISOString() === watchedAt);

	expect(result).toEqual({ status: 200, body: { success: true } });
	expect(created).toMatchObject({ profileId: "profile-1", mediaFileId: episodeFile?.id, isFullWatch: true });
});

test("refuses an invalid or future date with stable codes", async () => {
	signIn();
	const future = new Date(Date.now() + 86_400_000).toISOString();

	const invalid = await write("POST", "/v1/metadata/movie-a/history", { watchedAt: "not-a-date" });
	const futureResult = await write("POST", "/v1/metadata/movie-a/history", { watchedAt: future });
	const rows = await selectWatchedHistory(client());

	expect(invalid).toMatchObject({ status: 400, body: { code: "history.entry.invalid_date" } });
	expect(futureResult).toMatchObject({ status: 400, body: { code: "history.entry.future_date" } });
	expect(rows).toHaveLength(4);
});

test("refuses a media file or episode from another title", async () => {
	signIn();
	const { episodeId } = await insertSeriesEpisode(client(), null);

	const wrongFile = await write("POST", "/v1/metadata/show-1/history", { mediaFileId: movieFile });
	const wrongEpisode = await write("POST", "/v1/metadata/movie-a/history", { episodeId });
	const rows = await selectWatchedHistory(client());

	expect(wrongFile).toMatchObject({ status: 400, body: { code: "history.entry.media_mismatch" } });
	expect(wrongEpisode).toMatchObject({ status: 400, body: { code: "history.entry.episode_mismatch" } });
	expect(rows).toHaveLength(4);
});

test("writes a manual viewing only for the active profile", async () => {
	signIn("user-2");

	await write("POST", "/v1/metadata/movie-a/history?profileId=profile-1", { watchedAt: "2025-08-01T00:00:00.000Z" }, "profile-2");
	const rows = await selectWatchedHistory(client());
	const created = rows.find((row) => row.watchedAt.toISOString() === "2025-08-01T00:00:00.000Z");

	expect(created?.profileId).toBe("profile-2");
});

test("removes only the active profile's own viewing and audits the deletion", async () => {
	signIn("user-2");
	const denied = await write("DELETE", "/v1/me/watched-history/h-old", undefined, "profile-2");
	for (const stub of stubs.splice(0)) stub.restore();
	signIn();

	const removed = await write("DELETE", "/v1/me/watched-history/h-old");
	await Bun.sleep(0);
	const rows = await selectWatchedHistory(client());
	const audit = await selectAdminAuditLogs(client());

	expect(denied.status).toBe(404);
	expect(rows.some((row) => row.id === "h-old")).toBe(false);
	expect(removed).toEqual({ status: 204, body: null });
	expect(audit).toHaveLength(1);
	expect(audit[0]).toMatchObject({ action: "delete", resourceType: "watched_history", resourceId: "h-old" });
});
