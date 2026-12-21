import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { FFProbeResult } from "@/integrations/ffprobe/ffprobe.types";
import { videoParser } from "@/modules/scanner/probe/video-parser.service";
import { defaultDependencies } from "@/workers/definitions/media/media-file-ingest/dependencies.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { importFinding } from "./import.service";

// ffprobe, stats and the worker/sidecar side effects are the external boundaries;
// findings, metadata, media files and audit rows are real test-database rows.
mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	getFileStats: () => Promise.resolve({ size: 12_345, mtimeMs: 1234.7 }),
});

const db = useTestDatabase();
const stubs: MethodStub[] = [];
const filePath = "/media/Alpha (2020)/Alpha (2020).mkv";
const validProbe: FFProbeResult = {
	streams: [{ codec_type: "video", index: 0, codec_name: "h264", width: 1920, height: 1080 }],
	format: { duration: "90.000", bit_rate: "5000000" },
};

beforeEach(async () => {
	const client = db.client();
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Movies", type: "movies" });
	await client.insert(schema.metadata).values({
		id: "meta-1",
		stableKey: "meta-1",
		title: "Alpha",
		type: "movie",
		releaseDate: "2020-01-01",
	});
	await client.insert(schema.scanFindings).values({
		libraryId: "lib-1",
		filePath,
		fileName: "Alpha (2020).mkv",
		reason: "no_metadata_match",
	});
	stubs.push(
		stubMethod(videoParser, "probe", () => Promise.resolve(validProbe)),
		stubMethod(defaultDependencies, "saveSidecars", () => Promise.resolve()),
		stubMethod(defaultDependencies, "emitMediaDiscovered", () => Promise.resolve()),
		stubMethod(defaultDependencies, "emitMediaIdentified", () => Promise.resolve()),
		stubMethod(defaultDependencies, "enqueueAnalysis", () => Promise.resolve({ id: "analysis-1" })),
		stubMethod(defaultDependencies, "enqueueTrickplayGeneration", () => Promise.resolve()),
		stubMethod(defaultDependencies, "importSidecarSubtitles", () => Promise.resolve(0)),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

afterAll(() => {
	restoreModuleMocks();
});

async function mediaFiles(): Promise<Array<{ filePath: string; metadataId: string; fileName: string }>> {
	return await db
		.client()
		.select({
			filePath: schema.mediaFiles.filePath,
			metadataId: schema.mediaFiles.metadataId,
			fileName: schema.mediaFiles.fileName,
		})
		.from(schema.mediaFiles);
}

async function findings(): Promise<number> {
	return (await db.client().select().from(schema.scanFindings)).length;
}

async function auditResourceTypes(): Promise<string[]> {
	const rows = await db.client().select({ resourceType: schema.adminAuditLogs.resourceType }).from(schema.adminAuditLogs);

	return rows.map((row) => row.resourceType);
}

describe("manual import of an unmatched file", () => {
	test("creates a playable file for an existing title and keeps the finding", async () => {
		const result = await importFinding({ libraryId: "lib-1", filePath, metadataId: "meta-1" });

		expect(result).toMatchObject({ metadataId: "meta-1", created: true });
		expect(await mediaFiles()).toEqual([{ filePath, metadataId: "meta-1", fileName: "Alpha (2020).mkv" }]);
		expect(await findings()).toBe(1);
		await waitFor(async () => (await auditResourceTypes()).includes("media_file"));
	});

	test("creates a minimal title when no metadata id is given", async () => {
		const result = await importFinding({ libraryId: "lib-1", filePath });

		expect(result.metadataId).not.toBe("meta-1");
		const titles = await db.client().select({ title: schema.metadata.title }).from(schema.metadata);
		expect(titles.map((row) => row.title)).toContain("Alpha");
		expect(await mediaFiles()).toHaveLength(1);
		expect(await findings()).toBe(1);
		await waitFor(async () => (await auditResourceTypes()).includes("metadata"));
	});

	test("refuses a second import of a path that already has a media file", async () => {
		const [movie] = await db.client().insert(schema.movies).values({ stableKey: "meta-1", metadataId: "meta-1" }).returning();
		await db.client().insert(schema.mediaFiles).values({
			libraryId: "lib-1",
			metadataId: "meta-1",
			movieId: movie?.id,
			filePath,
			fileName: "Alpha (2020).mkv",
		});

		await expect(importFinding({ libraryId: "lib-1", filePath, metadataId: "meta-1" })).rejects.toMatchObject({
			code: "admin.curation.duplicate_path",
		});
		expect(await mediaFiles()).toHaveLength(1);
		expect(await findings()).toBe(1);
	});

	test("reports a probe failure with a stable code and creates no record", async () => {
		stubs.push(stubMethod(videoParser, "probe", () => Promise.resolve(null)));

		await expect(importFinding({ libraryId: "lib-1", filePath, metadataId: "meta-1" })).rejects.toMatchObject({
			code: "admin.curation.probe_failed",
		});
		expect(await mediaFiles()).toEqual([]);
		expect(await findings()).toBe(1);
	});

	test("refuses a path without a finding", async () => {
		await expect(importFinding({ libraryId: "lib-1", filePath: "/media/Absent.mkv", metadataId: "meta-1" })).rejects.toMatchObject({
			code: "admin.curation.finding_not_found",
		});
	});
});
