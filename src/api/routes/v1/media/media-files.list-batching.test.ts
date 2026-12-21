import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Elysia } from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertDefaultList } from "../../../../../tests/helpers/rows.fixture";
import { mediaFilesRoutes } from "./media-files.routes";

/** Statement counts need the timing proxy enabled at construction time. */
function useCountedTestDatabase() {
	let factory: DatabaseFactory | undefined;
	let tempDir = "";
	let spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-media-files-list-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"), { queryStats: true });
		factory.migrate();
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
const app = new Elysia().use(domainErrorsMiddleware).use(responseCacheMiddleware).use(mediaFilesRoutes);
const stubs: MethodStub[] = [];

beforeEach(async () => {
	invalidateResponseBodies();
	// Page totals are cached process-wide for 10 s; a fresh test database must not inherit them.
	clearCountCache();
	profilesRepository.invalidateCached("profile-1");
	await db.client().insert(schema.users).values({ id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await db.client().insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Ada" });
	await db.client().insert(schema.libraries).values({ id: "lib-1", name: "Movies", type: "movies" });
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	profilesRepository.invalidateCached("profile-1");
});

async function seedFile(id: string, stamp: string): Promise<void> {
	const client = db.client();
	await client.insert(schema.metadata).values({
		id: `meta-${id}`,
		stableKey: `meta-${id}`,
		title: `Title ${id}`,
		titleKey: `title ${id}`,
		sortTitleKey: `title ${id}`,
		type: "movie",
		releaseDate: "2020-01-01",
	});
	await client.insert(schema.movies).values({ id: `movie-${id}`, stableKey: `meta-${id}`, metadataId: `meta-${id}` });
	await client.insert(schema.mediaFiles).values({
		id,
		libraryId: "lib-1",
		metadataId: `meta-${id}`,
		movieId: `movie-${id}`,
		filePath: `/media/${id}.mkv`,
		fileName: `${id}.mkv`,
		createdAt: new Date(stamp),
		updatedAt: new Date(stamp),
	});
}

function listRequest(query: string): Request {
	return new Request(`http://localhost/media-files${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

interface ListRow {
	id?: string;
	fileName?: string;
	state?: { inDefaultList: boolean; status: string; progressPercent: number | null };
	artifacts?: Array<{ id: string; kind: string }>;
	chapters?: Array<{ id: string; title: string | null; startSeconds: number; endSeconds: number; index: number }>;
}

test("a three-row media files list loads its fragments in one batched statement set for the page", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedFile("mf-a", "2026-01-01T00:00:01.000Z");
	await seedFile("mf-b", "2026-01-01T00:00:02.000Z");
	await seedFile("mf-c", "2026-01-01T00:00:03.000Z");
	await db.client().insert(schema.playbackProgress).values({
		profileId: "profile-1",
		mediaFileId: "mf-a",
		position: 500,
		duration: 1000,
		completed: false,
	});
	await insertDefaultList(db.client(), { profileId: "profile-1", metadataId: "meta-mf-b" });
	await db
		.client()
		.insert(schema.mediaArtifacts)
		.values({
			id: "art-a",
			stableKey: "art-a",
			mediaFileId: "mf-a",
			pluginId: "core",
			kind: "trickplay",
			contentType: "image/webp",
			storageKey: "mf-a/art-a",
			createdAt: new Date("2026-01-01T00:01:00.000Z"),
			updatedAt: new Date("2026-01-01T00:01:00.000Z"),
		});
	await db.client().insert(schema.mediaChapters).values({
		id: "ch-a",
		mediaFileId: "mf-a",
		title: "Opening",
		startSeconds: 0,
		endSeconds: 120,
		chapterIndex: 0,
	});

	// Warm the profile caches so the measured request counts only this request's reads.
	const warmup = await app.handle(listRequest("?limit=3&include=state,artifacts,chapters"));
	await warmup.text();
	invalidateResponseBodies();
	db.reset();

	const response = await app.handle(listRequest("?limit=3&include=state,artifacts,chapters"));
	const body = (await response.json()) as { data: ListRow[]; total: number };
	const statements = db.statements();

	expect(response.status).toBe(200);
	expect(body.total).toBe(3);
	// Page + library + one batched read per fragment kind (no stream reads without
	// include=streams) — a per-row read would add at least four statements for
	// each of the two extra rows.
	expect(statements).toBe(6);

	const byId = new Map(body.data.map((row) => [row.id, row]));
	expect(byId.get("mf-a")?.state).toEqual({ inDefaultList: false, status: "in_progress", progressPercent: 50 });
	expect(byId.get("mf-a")?.artifacts?.map((artifact) => artifact.id)).toEqual(["art-a"]);
	expect(byId.get("mf-a")?.chapters).toEqual([{ id: "ch-a", title: "Opening", startSeconds: 0, endSeconds: 120, index: 0 }]);
	expect(byId.get("mf-b")?.state).toEqual({ inDefaultList: true, status: "unwatched", progressPercent: null });
	expect(byId.get("mf-b")?.artifacts).toEqual([]);
	expect(byId.get("mf-b")?.chapters).toEqual([]);
	expect(byId.get("mf-c")?.state).toEqual({ inDefaultList: false, status: "unwatched", progressPercent: null });
	expect(byId.get("mf-c")?.artifacts).toEqual([]);
	expect(byId.get("mf-c")?.chapters).toEqual([]);
});

test("a media files list page beyond the last row answers no fragments and runs no fragment reads", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedFile("mf-a", "2026-01-01T00:00:01.000Z");

	const warmup = await app.handle(listRequest("?page=99&limit=10&include=state,artifacts,chapters"));
	await warmup.text();
	invalidateResponseBodies();
	db.reset();

	const response = await app.handle(listRequest("?page=99&limit=10&include=state,artifacts,chapters"));
	const body = (await response.json()) as { data: ListRow[]; total: number };

	expect(response.status).toBe(200);
	expect(body.data).toEqual([]);
	expect(body.total).toBe(1);
	// Only the page reads run: an empty page has no rows whose fragments could load.
	expect(db.statements()).toBe(1);
});

test("a media files list projection without metadataId answers artifacts and chapters with no state", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedFile("mf-a", "2026-01-01T00:00:01.000Z");
	await db.client().insert(schema.playbackProgress).values({
		profileId: "profile-1",
		mediaFileId: "mf-a",
		position: 500,
		duration: 1000,
		completed: false,
	});
	await db
		.client()
		.insert(schema.mediaArtifacts)
		.values({
			id: "art-a",
			stableKey: "art-a",
			mediaFileId: "mf-a",
			pluginId: "core",
			kind: "trickplay",
			contentType: "image/webp",
			storageKey: "mf-a/art-a",
			createdAt: new Date("2026-01-01T00:01:00.000Z"),
			updatedAt: new Date("2026-01-01T00:01:00.000Z"),
		});
	await db.client().insert(schema.mediaChapters).values({
		id: "ch-a",
		mediaFileId: "mf-a",
		title: "Opening",
		startSeconds: 0,
		endSeconds: 120,
		chapterIndex: 0,
	});

	const projected = await app.handle(listRequest("?limit=1&fields=id,fileName&include=state,artifacts,chapters"));
	const projectedBody = (await projected.json()) as { data: ListRow[] };

	expect(projected.status).toBe(200);
	expect(projectedBody.data[0]?.artifacts?.map((artifact) => artifact.id)).toEqual(["art-a"]);
	expect(projectedBody.data[0]?.chapters?.map((chapter) => chapter.id)).toEqual(["ch-a"]);
	expect(projectedBody.data[0]).not.toHaveProperty("state");

	const noId = await app.handle(listRequest("?limit=1&fields=fileName&include=state,artifacts,chapters"));
	const noIdBody = (await noId.json()) as { data: ListRow[] };

	expect(noId.status).toBe(200);
	expect(Object.keys(noIdBody.data[0] ?? {})).toEqual(["fileName"]);
});
