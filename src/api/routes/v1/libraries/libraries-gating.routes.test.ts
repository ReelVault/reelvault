import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { resetCatalogMediaStatsCache } from "@/repositories/media/media-stats.repository";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profileSessionLocksRepository } from "@/repositories/users/profiles/profile-session-locks.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { clearCatalogFilterOptionsCache } from "@/services/catalog/catalog-filter-options.cache";
import { clearPluginStorageByteTotals } from "@/services/plugins/plugin-storage-quota.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertLibraries,
	insertLibraryPaths,
	insertMediaFiles,
	insertMetadata,
	insertMovies,
} from "../../../../../tests/helpers/rows.fixture";
import { librariesRoutes } from "./libraries.routes";

/** Statement counting needs the logger enabled; enabling it after construction counts without the timing proxy. */
function useCountedTestDatabase() {
	let factory: DatabaseFactory | undefined;
	let tempDir = "";
	let spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-libraries-gating-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"));
		factory.migrate();
		factory.enableQueryStats();
		profilePoliciesRepository.invalidate();
		profilePreferencesRepository.invalidateAll();
		profilesRepository.invalidateAllCached();
		profileSessionLocksRepository.invalidateAll();
		workerJobRepository.clearStatsCache();
		clearPluginStorageByteTotals();
		clearCatalogFilterOptionsCache();
		librariesRepository.clearStatsCache();
		clearCountCache();
		resetCatalogMediaStatsCache();
		const current = () => factory as DatabaseFactory;
		spies = [
			spyOn(databaseFactory, "getClient").mockImplementation((options) => current().getClient(options)),
			spyOn(databaseFactory, "transaction").mockImplementation((callback, options) => current().transaction(callback, options)),
			spyOn(databaseFactory, "runWrite").mockImplementation((write) => current().runWrite(write)),
		];
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory?.shutdown();
		factory = undefined;
		removeTreeSync(tempDir);
	});

	return {
		client: () => (factory as DatabaseFactory).getClient(),
		statements: () => (factory as DatabaseFactory).getQueryStats().queryCount,
		reset: () => (factory as DatabaseFactory).resetQueryStats(),
	};
}

const db = useCountedTestDatabase();
const app = new Elysia().use(domainErrorsMiddleware).use(librariesRoutes);
const stubs: MethodStub[] = [];

const CORE_KEYS = "createdAt,icon,id,imageId,name,type,updatedAt";

beforeEach(() => {
	clearRateLimitBuckets();
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

/** One library with one path, two media files (sizes 1000 and 2000) and one provider override. */
async function seedGateLibrary(): Promise<string> {
	const [library] = await insertLibraries(db.client(), { id: "lib-gate", name: "Gate movies", type: "movies" });
	if (!library) throw new Error("Expected the library insert to return a row");
	await insertLibraryPaths(db.client(), { id: "path-lib-gate", libraryId: library.id, stableKey: "lib-gate:root", path: "/media/gate" });
	await insertMetadata(db.client(), [
		{ id: "meta-gate-1", stableKey: "meta-gate-1", title: "Gate one", type: "movie", releaseDate: "2020-01-01" },
		{ id: "meta-gate-2", stableKey: "meta-gate-2", title: "Gate two", type: "movie", releaseDate: "2020-01-01" },
	]);
	await insertMovies(db.client(), [
		{ id: "movie-gate-1", stableKey: "meta-gate-1", metadataId: "meta-gate-1" },
		{ id: "movie-gate-2", stableKey: "meta-gate-2", metadataId: "meta-gate-2" },
	]);
	await insertMediaFiles(db.client(), [
		{
			id: "mf-gate-1",
			libraryId: library.id,
			metadataId: "meta-gate-1",
			movieId: "movie-gate-1",
			filePath: "/media/gate/one.mkv",
			fileName: "one.mkv",
			size: 1000,
		},
		{
			id: "mf-gate-2",
			libraryId: library.id,
			metadataId: "meta-gate-2",
			movieId: "movie-gate-2",
			filePath: "/media/gate/two.mkv",
			fileName: "two.mkv",
			size: 2000,
		},
	]);
	await db
		.client()
		.insert(schema.libraryProviderSettings)
		.values({ libraryId: library.id, providerId: "provider-a", priority: 1, enabled: true });

	return library.id;
}

async function getLibrary(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await app.handle(new Request(`http://localhost/libraries${path}`, { headers: { authorization: "Bearer test" } }));

	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function firstRow(body: Record<string, unknown>): Record<string, unknown> {
	const data = body.data as Array<Record<string, unknown>>;
	const row = data[0];
	if (!row) throw new Error("Expected a listed library row");

	return row;
}

test("the default library list runs only the page statement", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	await seedGateLibrary();

	const warmup = await getLibrary("?limit=24");
	expect(warmup.status).toBe(200);
	db.reset();
	const measured = await getLibrary("?limit=24");
	const row = firstRow(measured.body);

	expect(measured.status).toBe(200);
	// Page only: count and stats are warm from the warmup, and the paths load the
	// route prunes away does not run.
	expect(db.statements()).toBe(1);
	expect(Object.keys(row).toSorted().join(",")).toBe(CORE_KEYS);
	expect(row.name).toBe("Gate movies");
});

test("a cold-stats default library list skips the paths and aggregate statements", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	await seedGateLibrary();

	const warmup = await getLibrary("?limit=24");
	expect(warmup.status).toBe(200);
	librariesRepository.clearStatsCache();
	clearCountCache();
	db.reset();
	const measured = await getLibrary("?limit=24");

	expect(measured.status).toBe(200);
	// Page + count only: no paths statement, no media_files aggregate.
	expect(db.statements()).toBe(2);
	expect(Object.keys(firstRow(measured.body)).toSorted().join(",")).toBe(CORE_KEYS);
});

test("include=paths on the library list loads paths with their stats", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const libraryId = await seedGateLibrary();

	const warmup = await getLibrary("?limit=24&include=paths");
	expect(warmup.status).toBe(200);
	librariesRepository.clearStatsCache();
	clearCountCache();
	db.reset();
	const measured = await getLibrary("?limit=24&include=paths");
	const row = firstRow(measured.body);
	const paths = row.paths as Array<Record<string, unknown>>;

	expect(measured.status).toBe(200);
	// Page + count + paths + cold aggregate.
	expect(db.statements()).toBe(4);
	expect(row.id).toBe(libraryId);
	expect(paths.map((path) => path.path)).toEqual(["/media/gate"]);
	expect(paths[0]?.fileCount).toBe(2);
	expect(paths[0]?.size).toBe(3000);
});

test("a non-administrator include=paths,health on the library list loads no paths or health", async () => {
	stubs.push(stubSignedInSession("viewer-1", "user"));
	const libraryId = await seedGateLibrary();

	const warmup = await getLibrary("?limit=24&include=paths,health");
	expect(warmup.status).toBe(200);
	librariesRepository.clearStatsCache();
	clearCountCache();
	db.reset();
	const measured = await getLibrary("?limit=24&include=paths,health");
	const row = firstRow(measured.body);

	expect(measured.status).toBe(200);
	// Page + count only: paths, the aggregate and path health are skipped for non-administrators.
	expect(db.statements()).toBe(2);
	expect(row.id).toBe(libraryId);
	expect(row).not.toHaveProperty("paths");
	expect(row).not.toHaveProperty("health");
});

test("a projected stats field on the library list loads the aggregate without paths", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const libraryId = await seedGateLibrary();

	const warmup = await getLibrary("?limit=24&fields=id,totalMediaFiles,totalSize");
	expect(warmup.status).toBe(200);
	librariesRepository.clearStatsCache();
	clearCountCache();
	db.reset();
	const measured = await getLibrary("?limit=24&fields=id,totalMediaFiles,totalSize");
	const row = firstRow(measured.body);

	expect(measured.status).toBe(200);
	// Page + count + aggregate; the paths statement does not run.
	expect(db.statements()).toBe(3);
	expect(Object.keys(row).toSorted().join(",")).toBe("id,totalMediaFiles,totalSize");
	expect(row.id).toBe(libraryId);
	expect(row.totalMediaFiles).toBe(2);
	expect(row.totalSize).toBe(3000);
});

test("fields naming paths without include=paths runs only the page statement on the list", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	await seedGateLibrary();

	const warmup = await getLibrary("?limit=24&fields=id,name,paths");
	expect(warmup.status).toBe(200);
	db.reset();
	const measured = await getLibrary("?limit=24&fields=id,name,paths");
	const row = firstRow(measured.body);

	expect(measured.status).toBe(200);
	expect(db.statements()).toBe(1);
	expect(Object.keys(row).toSorted().join(",")).toBe("id,name");
	expect(row.name).toBe("Gate movies");
});

test("an empty library list page runs only the page statement", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	await seedGateLibrary();

	const warmup = await getLibrary("?page=99&limit=24");
	expect(warmup.status).toBe(200);
	db.reset();
	const measured = await getLibrary("?page=99&limit=24");

	expect(measured.status).toBe(200);
	expect(db.statements()).toBe(1);
	expect(measured.body.data).toEqual([]);
	expect(measured.body.total).toBe(1);
});

test("the default library detail runs only the row statement", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const libraryId = await seedGateLibrary();

	const warmup = await getLibrary(`/${libraryId}`);
	expect(warmup.status).toBe(200);
	db.reset();
	const measured = await getLibrary(`/${libraryId}`);

	expect(measured.status).toBe(200);
	// Row only: paths, the aggregate and provider priorities are all pruned away.
	expect(db.statements()).toBe(1);
	expect(Object.keys(measured.body).toSorted().join(",")).toBe(CORE_KEYS);
	expect(measured.body.name).toBe("Gate movies");
});

test("a cold-stats default library detail skips the paths, aggregate and provider statements", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const libraryId = await seedGateLibrary();

	const warmup = await getLibrary(`/${libraryId}`);
	expect(warmup.status).toBe(200);
	librariesRepository.clearStatsCache();
	db.reset();
	const measured = await getLibrary(`/${libraryId}`);

	expect(measured.status).toBe(200);
	expect(db.statements()).toBe(1);
	expect(Object.keys(measured.body).toSorted().join(",")).toBe(CORE_KEYS);
});

test("include=paths on the library detail loads paths with their stats", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const libraryId = await seedGateLibrary();

	const warmup = await getLibrary(`/${libraryId}?include=paths`);
	expect(warmup.status).toBe(200);
	librariesRepository.clearStatsCache();
	db.reset();
	const measured = await getLibrary(`/${libraryId}?include=paths`);
	const paths = measured.body.paths as Array<Record<string, unknown>>;

	expect(measured.status).toBe(200);
	// Row + paths + cold aggregate; provider priorities stay unloaded.
	expect(db.statements()).toBe(3);
	expect(paths.map((path) => path.path)).toEqual(["/media/gate"]);
	expect(paths[0]?.fileCount).toBe(2);
	expect(paths[0]?.size).toBe(3000);
	expect(measured.body).not.toHaveProperty("providerPriorities");
});

test("a projected provider field on the library detail loads the provider statement", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const libraryId = await seedGateLibrary();

	const warmup = await getLibrary(`/${libraryId}?fields=id,name,providerPriorities`);
	expect(warmup.status).toBe(200);
	db.reset();
	const measured = await getLibrary(`/${libraryId}?fields=id,name,providerPriorities`);

	expect(measured.status).toBe(200);
	// Row + provider priorities.
	expect(db.statements()).toBe(2);
	expect(Object.keys(measured.body).toSorted().join(",")).toBe("id,name,providerPriorities");
	expect(measured.body.id).toBe(libraryId);
	expect(measured.body.providerPriorities).toEqual([{ providerId: "provider-a", priority: 1, enabled: true }]);
});

test("fields naming paths without include=paths runs only the row statement on the detail", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const libraryId = await seedGateLibrary();

	const warmup = await getLibrary(`/${libraryId}?fields=id,name,paths`);
	expect(warmup.status).toBe(200);
	db.reset();
	const measured = await getLibrary(`/${libraryId}?fields=id,name,paths`);

	expect(measured.status).toBe(200);
	expect(db.statements()).toBe(1);
	expect(Object.keys(measured.body).toSorted().join(",")).toBe("id,name");
	expect(measured.body.name).toBe("Gate movies");
});

test("siblings=true on the library detail keeps paths and provider priorities", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const libraryId = await seedGateLibrary();
	const [other] = await insertLibraries(db.client(), { id: "lib-other", name: "Other shows", type: "tv_shows" });
	if (!other) throw new Error("Expected the other library insert to return a row");

	const measured = await getLibrary(`/${libraryId}?siblings=true`);
	const paths = measured.body.paths as Array<Record<string, unknown>>;
	const siblings = measured.body.siblings as Array<Record<string, unknown>>;

	expect(measured.status).toBe(200);
	expect(paths.map((path) => path.path)).toEqual(["/media/gate"]);
	expect(measured.body.providerPriorities).toEqual([{ providerId: "provider-a", priority: 1, enabled: true }]);
	expect(siblings.map((sibling) => sibling.id)).toEqual(["lib-other"]);
});
