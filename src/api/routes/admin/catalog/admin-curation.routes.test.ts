import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { FFProbeResult } from "@/integrations/ffprobe/ffprobe.types";
import { videoParser } from "@/modules/scanner/probe/video-parser.service";
import { defaultDependencies } from "@/workers/definitions/media/media-file-ingest/dependencies.utils";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminCurationRoutes } from "./admin-curation.routes";

mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	getFileStats: () => Promise.resolve({ size: 12_345, mtimeMs: 1234.7 }),
});

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminCurationRoutes);
const headers = { authorization: "Bearer curator-admin", "content-type": "application/json" };
const stubs: MethodStub[] = [];

beforeEach(async () => {
	clearRateLimitBuckets();
	const client = db.client();
	await client.insert(schema.users).values({
		id: "curator-admin",
		name: "Admin",
		email: "admin@example.com",
		emailVerified: true,
		role: "admin",
	});
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Movies", type: "movies" });
	await client.insert(schema.metadata).values([
		{ id: "meta-1", stableKey: "meta-1", title: "Alpha", type: "movie", releaseDate: "2020-01-01" },
		{ id: "meta-tv", stableKey: "meta-tv", title: "Other", type: "tv_show", releaseDate: "2020-01-01" },
	]);
	await client.insert(schema.scanFindings).values({
		libraryId: "lib-1",
		filePath: "/media/Alpha.mkv",
		fileName: "Alpha.mkv",
		reason: "no_metadata_match",
	});
	stubs.push(
		stubMethod(videoParser, "probe", () =>
			Promise.resolve({
				streams: [{ codec_type: "video", index: 0, codec_name: "h264", width: 1920, height: 1080 }],
				format: { duration: "90.000", bit_rate: "5000000" },
			} satisfies FFProbeResult),
		),
		stubMethod(defaultDependencies, "saveSidecars", () => Promise.resolve()),
		stubMethod(defaultDependencies, "emitMediaDiscovered", () => Promise.resolve()),
		stubMethod(defaultDependencies, "emitMediaIdentified", () => Promise.resolve()),
		stubMethod(defaultDependencies, "enqueueAnalysis", () => Promise.resolve({ id: "analysis-1" })),
		stubMethod(defaultDependencies, "enqueueTrickplayGeneration", () => Promise.resolve()),
		stubMethod(defaultDependencies, "importSidecarSubtitles", () => Promise.resolve(0)),
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "curator-admin",
				name: "Admin",
				email: "admin@example.com",
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
				role: "admin",
				banned: false,
			},
			session: { id: "session-1" },
		})),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

afterAll(() => {
	restoreModuleMocks();
});

async function request(path: string, body?: object): Promise<Response> {
	return await app.handle(
		new Request(`http://localhost/admin${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers,
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}),
	);
}

describe("admin curation routes", () => {
	test("lists findings with the server paging envelope and search", async () => {
		const response = await request("/curation/findings?libraryId=lib-1&q=alpha&limit=1");

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			page: 1,
			limit: 1,
			total: 1,
			totalPages: 1,
			hasMore: false,
			data: [{ libraryId: "lib-1", filePath: "/media/Alpha.mkv", reason: "no_metadata_match", blocked: false }],
		});
	});

	test("reports foreign metadata with a stable code", async () => {
		const response = await request("/curation/findings/bulk-match", {
			libraryId: "lib-1",
			metadataId: "meta-tv",
			filePaths: ["/media/Alpha.mkv"],
		});

		expect(response.status).toBe(400);
		expect((await response.json()).code).toBe("admin.curation.foreign_metadata");
	});

	test("previews a match without importing it", async () => {
		const response = await request("/curation/findings/bulk-match", {
			libraryId: "lib-1",
			metadataId: "meta-1",
			filePaths: ["/media/Alpha.mkv"],
			dryRun: true,
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			dryRun: true,
			summary: { ok: 0, failed: 0, skipped: 0 },
			metadataId: "meta-1",
			results: [{ id: "/media/Alpha.mkv", status: "wouldApply", mediaFileId: null }],
		});
		expect(await db.client().select().from(schema.mediaFiles)).toEqual([]);
	});

	test("imports an unmatched file and refuses a second import at the same path", async () => {
		const body = { libraryId: "lib-1", filePath: "/media/Alpha.mkv", metadataId: "meta-1" };

		const created = await request("/curation/import", body);
		expect(created.status).toBe(200);
		expect(await created.json()).toMatchObject({ metadataId: "meta-1", created: true });
		expect(await db.client().select().from(schema.scanFindings)).toHaveLength(1);

		const duplicate = await request("/curation/import", body);
		expect(duplicate.status).toBe(409);
		expect((await duplicate.json()).code).toBe("admin.curation.duplicate_path");
	});

	test("previews a block without writing it", async () => {
		const response = await request("/curation/findings/bulk-block", {
			libraryId: "lib-1",
			paths: ["/media/Alpha.mkv"],
			blocked: true,
			dryRun: true,
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			dryRun: true,
			summary: { ok: 0, failed: 0, skipped: 0 },
			results: [{ id: "/media/Alpha.mkv", status: "wouldApply" }],
			changedPaths: ["/media/Alpha.mkv"],
		});
		expect(await db.client().select().from(schema.scanBlockedPaths)).toEqual([]);
	});
});
