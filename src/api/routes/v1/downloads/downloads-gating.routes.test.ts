import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile, insertSeriesEpisode } from "../../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfiles, insertVerifiedUser } from "../../../../../tests/helpers/rows.fixture";
import { downloadsRoutes } from "./downloads.routes";

/** Statement counts need the timing proxy enabled at construction time. */
function useCountedTestDatabase() {
	let factory: DatabaseFactory | undefined;
	let tempDir = "";
	let spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-downloads-gating-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"), { queryStats: true });
		factory.migrate();
		// Policy, profile and preference caches are process-wide; a fresh database must not see the previous test's rows.
		profilePoliciesRepository.invalidate();
		profilePreferencesRepository.invalidateAll();
		profilesRepository.invalidateAllCached();
		spies = [
			spyOn(databaseFactory, "getClient").mockImplementation((options) => factory!.getClient(options)),
			spyOn(databaseFactory, "transaction").mockImplementation((callback, options) => factory!.transaction(callback, options)),
			spyOn(databaseFactory, "runWrite").mockImplementation((write) => factory!.runWrite(write)),
		];
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory = undefined;
		removeTreeSync(tempDir);
	});

	return {
		client: () => factory!.getClient(),
		statements: () => factory!.getQueryStats().queryCount,
		reset: () => factory!.resetQueryStats(),
	};
}

const db = useCountedTestDatabase();
const app = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(downloadsRoutes);
const stubs: MethodStub[] = [];

const HEADERS = { authorization: "Bearer test", "x-profile-id": "profile-1" };

interface DownloadsPage {
	data: Array<Record<string, unknown>>;
	total: number;
}

function at(day: number): Date {
	return new Date(Date.UTC(2026, 0, day));
}

beforeEach(async () => {
	clearRateLimitBuckets();
	stubs.push(stubSignedInSession("user-1"));
	await insertVerifiedUser(db.client(), "user-1", "Ann");
	await insertProfiles(db.client(), [{ id: "profile-1", userId: "user-1", name: "Ann" }]);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

/**
 * Three downloads: a pinned completed movie (day 1), a completed episode of
 * "Show" (day 2) and a second completed movie download (day 3).
 */
async function seedDownloads(): Promise<void> {
	const client = db.client();
	const movieFileId = await insertMovieMediaFile(client, "/media/movie.mkv", "movie-1");
	await client.update(schema.metadata).set({ title: "Heat" }).where(eq(schema.metadata.id, "movie-1"));
	const { episodeId } = await insertSeriesEpisode(client, null);
	const [seriesFile] = await client
		.select({ id: schema.mediaFiles.id })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.episodeId, episodeId));
	if (!seriesFile) throw new Error("The series fixture must insert an episode file");

	await client.insert(schema.downloads).values([
		{
			id: "dl-movie",
			profileId: "profile-1",
			mediaFileId: movieFileId,
			status: "completed",
			sizeBytes: 100,
			fileName: "heat.mp4",
			createdAt: at(1),
		},
		{
			id: "dl-series",
			profileId: "profile-1",
			mediaFileId: seriesFile.id,
			status: "completed",
			sizeBytes: 200,
			fileName: "pilot.mp4",
			createdAt: at(2),
		},
		{
			id: "dl-movie-second",
			profileId: "profile-1",
			mediaFileId: movieFileId,
			status: "completed",
			sizeBytes: 300,
			fileName: "heat-2.mp4",
			createdAt: at(3),
		},
	]);
	await client.insert(schema.downloadPins).values({ downloadId: "dl-movie" });
}

function request(path: string): Request {
	return new Request(`http://localhost${path}`, { headers: HEADERS });
}

/** Warms the profile caches so the measured request counts only its own reads. */
async function countedFetch(path: string): Promise<{ status: number; body: unknown }> {
	const warmup = await app.handle(request(path));
	await warmup.text();
	db.reset();

	const response = await app.handle(request(path));

	return { status: response.status, body: (await response.json()) as unknown };
}

async function countedGet(path: string): Promise<{ status: number; body: DownloadsPage }> {
	const { status, body } = await countedFetch(path);

	return { status, body: body as DownloadsPage };
}

async function countedGetDetail(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
	const { status, body } = await countedFetch(path);

	return { status, body: body as Record<string, unknown> };
}

test("a downloads list without include=display skips the pin lookup and answers the job core", async () => {
	await seedDownloads();

	const { status, body } = await countedGet("/v1/me/downloads?limit=24");

	expect(status).toBe(200);
	// Page + count + quota: no pin read, because the route prunes the pin and display fields.
	expect(db.statements()).toBe(3);
	expect(body.total).toBe(3);
	expect(body.data.map((row) => row.id)).toEqual(["dl-movie-second", "dl-series", "dl-movie"]);
	expect(body.data[2]).not.toHaveProperty("pinned");
	expect(body.data[2]).not.toHaveProperty("title");
});

test("a downloads list with include=display reads the pins and answers the display fields", async () => {
	await seedDownloads();

	const { status, body } = await countedGet("/v1/me/downloads?limit=24&include=display");

	expect(status).toBe(200);
	expect(db.statements()).toBe(4);
	expect(body.data).toEqual([
		expect.objectContaining({ id: "dl-movie-second", pinned: false, type: "movie", mediaType: "movie", title: "Heat" }),
		expect.objectContaining({ id: "dl-series", pinned: false, type: "series", mediaType: "tv_show", title: "Show", episodeTitle: "Pilot" }),
		expect.objectContaining({ id: "dl-movie", pinned: true, type: "movie", mediaType: "movie", title: "Heat" }),
	]);
});

test("a downloads list whose fields name display fields keeps the display read and prunes them without include", async () => {
	await seedDownloads();

	const { status, body } = await countedGet("/v1/me/downloads?limit=24&fields=id,title,pinned");

	expect(status).toBe(200);
	expect(db.statements()).toBe(4);
	expect(body.data).toEqual([{ id: "dl-movie-second" }, { id: "dl-series" }, { id: "dl-movie" }]);
});

test("a downloads list with fields and include=display answers exactly the named display fields", async () => {
	await seedDownloads();

	const { status, body } = await countedGet("/v1/me/downloads?limit=24&fields=id,title,pinned&include=display");

	expect(status).toBe(200);
	expect(db.statements()).toBe(4);
	expect(body.data).toEqual([
		{ id: "dl-movie-second", title: "Heat", pinned: false },
		{ id: "dl-series", title: "Show", pinned: false },
		{ id: "dl-movie", title: "Heat", pinned: true },
	]);
});

test("a downloads list filtered by type keeps the metadata join without the pin lookup", async () => {
	await seedDownloads();

	const { status, body } = await countedGet("/v1/me/downloads?limit=24&type=movie");

	expect(status).toBe(200);
	expect(db.statements()).toBe(3);
	expect(body.total).toBe(2);
	expect(body.data.map((row) => row.id)).toEqual(["dl-movie-second", "dl-movie"]);
});

test("a downloads list searched by episode title keeps the episode join without the pin lookup", async () => {
	await seedDownloads();

	const { status, body } = await countedGet("/v1/me/downloads?limit=24&q=Pilot");

	expect(status).toBe(200);
	expect(db.statements()).toBe(3);
	expect(body.total).toBe(1);
	expect(body.data.map((row) => row.id)).toEqual(["dl-series"]);
});

test("a downloads list sorted by title keeps the metadata join without the pin lookup", async () => {
	await seedDownloads();

	const { status, body } = await countedGet("/v1/me/downloads?limit=24&sortBy=title&sortOrder=asc");

	expect(status).toBe(200);
	expect(db.statements()).toBe(3);
	expect(body.data.map((row) => row.id)).toEqual(["dl-movie", "dl-movie-second", "dl-series"]);
});

test("an empty downloads page with include=display runs no pin lookup", async () => {
	await seedDownloads();

	const { status, body } = await countedGet("/v1/me/downloads?page=99&limit=24&include=display");

	expect(status).toBe(200);
	expect(db.statements()).toBe(3);
	expect(body.data).toEqual([]);
	expect(body.total).toBe(3);
});

test("a download detail without include answers its pin and skips the display joins", async () => {
	await seedDownloads();

	const { status, body } = await countedGetDetail("/v1/me/downloads/dl-movie");

	expect(status).toBe(200);
	// Page + count + pin: the pin is answered on the detail read, the title fields are pruned.
	expect(db.statements()).toBe(3);
	expect(body).toMatchObject({ id: "dl-movie", pinned: true, metadataId: "movie-1" });
	expect(body).not.toHaveProperty("title");
});

test("a download detail with include=display answers its title and pin", async () => {
	await seedDownloads();

	const { status, body } = await countedGetDetail("/v1/me/downloads/dl-movie?include=display");

	expect(status).toBe(200);
	expect(db.statements()).toBe(3);
	expect(body).toMatchObject({ id: "dl-movie", pinned: true, title: "Heat", type: "movie" });
});

test("a download detail projected to core fields skips the pin lookup", async () => {
	await seedDownloads();

	const { status, body } = await countedGetDetail("/v1/me/downloads/dl-movie?fields=id,status");

	expect(status).toBe(200);
	expect(db.statements()).toBe(2);
	expect(body).toEqual({ id: "dl-movie", status: "completed" });
});

test("a download detail whose fields name a title field prunes it without include and skips the pin lookup", async () => {
	await seedDownloads();

	const { status, body } = await countedGetDetail("/v1/me/downloads/dl-series?fields=id,title");

	expect(status).toBe(200);
	expect(db.statements()).toBe(2);
	expect(body).toEqual({ id: "dl-series" });
});
