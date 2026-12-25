import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profileSessionLocksRepository } from "@/repositories/users/profiles/profile-session-locks.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertGenres, insertMetadata, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { metadataRoutes } from "./metadata.routes";

function invalidateProfileCaches(): void {
	profilePoliciesRepository.invalidate();
	profilePreferencesRepository.invalidateAll();
	profilesRepository.invalidateAllCached();
	profileSessionLocksRepository.invalidateAll();
}

function installFactorySpies(target: DatabaseFactory): Array<{ mockRestore(): void }> {
	return [
		spyOn(databaseFactory, "getClient").mockImplementation((options) => target.getClient(options)),
		spyOn(databaseFactory, "transaction").mockImplementation((callback, options) => target.transaction(callback, options)),
		spyOn(databaseFactory, "runWrite").mockImplementation((write) => target.runWrite(write)),
	];
}

/** Statement counts need the timing proxy enabled at construction time. */
function useCountedTestDatabase() {
	let factory: DatabaseFactory | undefined;
	let tempDir = "";
	let spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(joinPath(tmpdir(), "rv-metadata-list-"));
		factory = new DatabaseFactory(joinPath(tempDir, "test.sqlite"), { queryStats: true });
		factory.migrate();
		invalidateProfileCaches();
		spies = installFactorySpies(factory);
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory = undefined;
		removeTreeSync(tempDir);
	});

	return {
		client() {
			return factory!.getClient();
		},
		statements() {
			return factory!.getQueryStats().queryCount;
		},
		reset() {
			factory!.resetQueryStats();
		},
	};
}

const db = useCountedTestDatabase();
const app = new Elysia().use(domainErrorsMiddleware).use(metadataRoutes);
const stubs: MethodStub[] = [];
const CORE_FIELDS = [
	"contentRating",
	"createdAt",
	"id",
	"latestMediaCreatedAt",
	"newContent",
	"originCountry",
	"originalTitle",
	"overview",
	"releaseDate",
	"runtimeSeconds",
	"status",
	"tagline",
	"title",
	"type",
	"updatedAt",
];

afterAll(() => clearRateLimitBuckets());

beforeEach(async () => {
	clearRateLimitBuckets();
	invalidateResponseBodies();
	clearCountCache();
	stubs.push(stubSignedInSession("user-1"));
	await insertUsers(db.client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await profilePreferencesRepository.reset({ profileId: "profile-1" });
	await insertMetadata(db.client(), { id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2026-01-01" });
	await insertGenres(db.client(), { id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
	await db.client().insert(schema.metadataGenres).values({ metadataId: "show-1", genreId: "genre-drama" });
	await db
		.client()
		.insert(schema.images)
		.values({ id: "img-poster", stableKey: "img-poster", localPath: "/img/poster.jpg", contentType: "image/jpeg" });
	await db.client().insert(schema.metadataImages).values({ metadataId: "show-1", imageId: "img-poster", imageType: "poster" });
	await db
		.client()
		.insert(schema.metadataRatings)
		.values({ metadataId: "show-1", source: "tmdb", label: "TMDB", value: 7, votes: 100, maxValue: 10, url: "https://example.test/tmdb" });
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

function listRequest(query: string): Request {
	return new Request(`http://localhost/metadata?${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

/** Runs the request once unmeasured so prepared statements and caches are warm, then resets the counter. */
async function measuredList(query: string): Promise<{ response: Response; statements: number }> {
	const warmup = await app.handle(listRequest(query));
	await warmup.text();
	db.reset();
	const response = await app.handle(listRequest(query));

	return { response, statements: db.statements() };
}

test("the metadata list default request issues no relation statements", async () => {
	const { response, statements } = await measuredList("metadataIds=show-1");
	const body = (await response.json()) as { data: Array<Record<string, unknown>>; total: number };

	expect(response.status).toBe(200);
	expect(body.total).toBe(1);
	// The count is cached by the warmup, so only the root page select runs.
	expect(statements).toBe(1);
	expect(Object.keys(body.data[0] ?? {}).toSorted()).toEqual(CORE_FIELDS);
});

test("the metadata list issues only the genres statement when genres is included", async () => {
	const { response, statements } = await measuredList("metadataIds=show-1&include=genres");
	const body = (await response.json()) as { data: Array<{ genres?: Array<{ name: string }>; images?: unknown; rating?: unknown }> };

	expect(response.status).toBe(200);
	// Root page select plus the one batched genres read.
	expect(statements).toBe(2);
	expect(body.data[0]?.genres?.map((genre) => genre.name)).toEqual(["Drama"]);
	expect(body.data[0]).not.toHaveProperty("images");
	expect(body.data[0]).not.toHaveProperty("rating");
});

test("the metadata list issues the images, genres and rating statements when all three are included", async () => {
	const { response, statements } = await measuredList("metadataIds=show-1&include=images,genres,rating");
	const body = (await response.json()) as {
		data: Array<{
			genres?: Array<{ name: string }>;
			images?: Array<{ imageType: string }>;
			rating?: { scores: Array<{ source: string; value: number }> };
		}>;
	};

	expect(response.status).toBe(200);
	// Root page select plus one batched read per included relation.
	expect(statements).toBe(4);
	expect(body.data[0]?.genres?.map((genre) => genre.name)).toEqual(["Drama"]);
	expect(body.data[0]?.images?.map((image) => image.imageType)).toEqual(["poster"]);
	expect(body.data[0]?.rating?.scores.map((score) => ({ source: score.source, value: score.value }))).toEqual([
		{ source: "tmdb", value: 7 },
	]);
});

test("the metadata list with fields and include loads the relations its fields name", async () => {
	const { response, statements } = await measuredList("metadataIds=show-1&fields=id,title,genres,images,rating&include=genres");
	const body = (await response.json()) as { data: Array<Record<string, unknown> & { genres?: Array<{ name: string }> }> };

	expect(response.status).toBe(200);
	// The explicit projection loads per its fields, untouched by the include gate.
	expect(statements).toBe(4);
	expect(Object.keys(body.data[0] ?? {}).toSorted()).toEqual(["genres", "id", "latestMediaCreatedAt", "newContent", "title"]);
	expect(body.data[0]?.genres?.map((genre) => genre.name)).toEqual(["Drama"]);
});

test("the metadata list empty default page issues no relation statements", async () => {
	const { response, statements } = await measuredList("metadataIds=missing-title");
	const body = (await response.json()) as { data: unknown[]; total: number };

	expect(response.status).toBe(200);
	expect(body.data).toEqual([]);
	expect(body.total).toBe(0);
	expect(statements).toBe(1);
});
