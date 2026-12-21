import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

const { meRoutes } = await import("./me.routes");
const app = new Elysia().use(domainErrorsMiddleware).use(meRoutes);
const db = useTestDatabase();
const stubs: MethodStub[] = [];

const AUTH_HEADERS = { authorization: "Bearer test", "x-profile-id": "profile-1" };
const CSV_DISPOSITION = /^attachment; filename="reelvault-history-profile-1-\d{4}-\d{2}-\d{2}\.csv"$/;
const JSON_DISPOSITION = /^attachment; filename="reelvault-history-profile-1-\d{4}-\d{2}-\d{2}\.json"$/;

beforeEach(async () => {
	clearRateLimitBuckets();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
	await db
		.client()
		.insert(schema.users)
		.values([
			{ id: "user-1", name: "Ada", email: "ada@example.test", emailVerified: true },
			{ id: "user-2", name: "Bob", email: "bob@example.test", emailVerified: true },
		]);
	await db
		.client()
		.insert(schema.profiles)
		.values([
			{ id: "profile-1", userId: "user-1", name: "Main" },
			{ id: "profile-2", userId: "user-2", name: "Other" },
		]);
	const mine = await insertMovieMediaFile(db.client(), "/media/mine.mkv", "movie-mine");
	const theirs = await insertMovieMediaFile(db.client(), "/media/theirs.mkv", "movie-theirs");
	await db
		.client()
		.insert(schema.watchedHistory)
		.values([
			{
				id: "h-mine",
				profileId: "profile-1",
				mediaFileId: mine,
				watchedAt: new Date("2026-01-02T00:00:00.000Z"),
				durationWatched: 600,
				isFullWatch: true,
			},
			{
				id: "h-theirs",
				profileId: "profile-2",
				mediaFileId: theirs,
				watchedAt: new Date("2026-01-03T00:00:00.000Z"),
				durationWatched: 300,
				isFullWatch: false,
			},
		]);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
	clearRateLimitBuckets();
});

test("streams a CSV attachment with private, non-cacheable headers", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(new Request("http://localhost/me/watched-history/export", { headers: AUTH_HEADERS }));
	const body = await response.text();

	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
	expect(response.headers.get("Cache-Control")).toBe("private, no-store");
	expect(response.headers.get("Content-Disposition")).toMatch(CSV_DISPOSITION);
	expect(body.split("\n")[0]).toBe("title,type,year,season,episode,watchedAt,position,duration,completed,source");
	expect(body).toContain("movie-mine,movie,2020,,,2026-01-02T00:00:00.000Z,600,,true,history\n");
});

test("streams a JSON attachment for format=json", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(new Request("http://localhost/me/watched-history/export?format=json", { headers: AUTH_HEADERS }));
	const body = await response.text();

	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("application/json");
	expect(response.headers.get("Content-Disposition")).toMatch(JSON_DISPOSITION);
	expect(JSON.parse(body)).toEqual([
		{
			title: "movie-mine",
			type: "movie",
			year: "2020",
			season: null,
			episode: null,
			watchedAt: "2026-01-02T00:00:00.000Z",
			position: 600,
			duration: null,
			completed: true,
			source: "history",
		},
	]);
});

test("includes a viewing later on a date-only export bound", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(db.client(), "/media/late.mkv", "movie-late");
	await db
		.client()
		.insert(schema.watchedHistory)
		.values({
			id: "h-late",
			profileId: "profile-1",
			mediaFileId,
			watchedAt: new Date("2025-03-05T20:00:00.000Z"),
			durationWatched: 600,
			isFullWatch: true,
		});

	const response = await app.handle(
		new Request("http://localhost/me/watched-history/export?format=json&to=2025-03-05", { headers: AUTH_HEADERS }),
	);

	expect(response.status).toBe(200);
	expect(JSON.parse(await response.text())).toEqual([
		{
			title: "movie-late",
			type: "movie",
			year: "2020",
			season: null,
			episode: null,
			watchedAt: "2025-03-05T20:00:00.000Z",
			position: 600,
			duration: null,
			completed: true,
			source: "history",
		},
	]);
});

test("refuses an invalid export date with a stable code", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(new Request("http://localhost/me/watched-history/export?to=not-a-date", { headers: AUTH_HEADERS }));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "history.export.invalid_date" });
});

test("refuses an unsupported format with a stable code", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(new Request("http://localhost/me/watched-history/export?format=xml", { headers: AUTH_HEADERS }));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "history.export.invalid_format" });
});

test("ignores profile and user overrides in the query string", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(
		new Request("http://localhost/me/watched-history/export?profileId=profile-2&userId=user-2", { headers: AUTH_HEADERS }),
	);
	const body = await response.text();

	expect(response.status).toBe(200);
	expect(body).toContain("movie-mine");
	expect(body).not.toContain("movie-theirs");
});
