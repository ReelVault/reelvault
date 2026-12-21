import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { FFProbeResult } from "@/integrations/ffprobe/ffprobe.types";
import { videoParser } from "@/modules/scanner/probe/video-parser.service";
import { providerService } from "@/plugins/capabilities/provider.service";
import { scanBlockedPathsRepository } from "@/repositories/libraries/scan-blocked-paths.repository";
import { defaultDependencies } from "@/workers/definitions/media/media-file-ingest/dependencies.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { bulkMatchFindings, getFindingCandidates, listFindings, setBlockedPaths, setFindingsIgnored } from "./curation.service";

// Probe and stats are the external boundaries; metadata, findings, media files and
// audit rows are real test-database rows.
mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	getFileStats: () => Promise.resolve({ size: 12_345, mtimeMs: 1234.7 }),
});

const db = useTestDatabase();
const stubs: MethodStub[] = [];
const validProbe: FFProbeResult = {
	streams: [{ codec_type: "video", index: 0, codec_name: "h264", width: 1920, height: 1080 }],
	format: { duration: "90.000", bit_rate: "5000000" },
};
const paths: [string, string] = ["/media/Alpha (2020)/Alpha (2020).mkv", "/media/Beta (2021)/Beta (2021).mkv"];

beforeEach(async () => {
	const client = db.client();
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Movies", type: "movies" });
	await client.insert(schema.metadata).values([
		{ id: "meta-1", stableKey: "meta-1", title: "Alpha", type: "movie", releaseDate: "2020-01-01" },
		{ id: "meta-tv", stableKey: "meta-tv", title: "Other", type: "tv_show", releaseDate: "2020-01-01" },
	]);
	for (const filePath of paths) {
		await client.insert(schema.scanFindings).values({
			libraryId: "lib-1",
			filePath,
			fileName: filePath.split("/").at(-1) ?? "",
			reason: "no_metadata_match",
		});
	}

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

async function mediaFilePaths(): Promise<string[]> {
	const rows = await db.client().select({ filePath: schema.mediaFiles.filePath }).from(schema.mediaFiles);

	return rows.map((row) => row.filePath);
}

async function auditResourceTypes(): Promise<string[]> {
	const rows = await db.client().select({ resourceType: schema.adminAuditLogs.resourceType }).from(schema.adminAuditLogs);

	return rows.map((row) => row.resourceType);
}

describe("curator findings report", () => {
	test("pages findings and reports both blocked status and search matches", async () => {
		await setBlockedPaths({ libraryId: "lib-1", paths: [paths[0] ?? ""], blocked: true });

		const first = await listFindings({ libraryId: "lib-1", page: 1, limit: 1, q: "beta" });
		expect(first).toMatchObject({ page: 1, limit: 1, total: 1, totalPages: 1, hasMore: false });
		expect(first.data).toEqual([
			{
				libraryId: "lib-1",
				filePath: paths[1],
				fileName: "Beta (2021).mkv",
				source: "scan",
				reason: "no_metadata_match",
				status: "active",
				blocked: false,
				mediaFileId: null,
				suspect: null,
				decodeErrors: null,
			},
		]);

		const blocked = await listFindings({ libraryId: "lib-1", blocked: true });
		expect(blocked.data.map((item) => item.filePath)).toEqual([paths[0]]);
	});
});

describe("curator bulk match", () => {
	test("matches each selected finding and consumes it", async () => {
		const outcome = await bulkMatchFindings({ libraryId: "lib-1", metadataId: "meta-1", filePaths: paths });

		expect(outcome.results.map((result) => result.status)).toEqual(["ok", "ok"]);
		expect(await mediaFilePaths()).toEqual(paths);
		expect(await db.client().select().from(schema.scanFindings)).toEqual([]);
		await waitFor(async () => (await auditResourceTypes()).includes("curation_match"));
	}, 10_000); // waits for a detached audit write: the 5s default is not a bound this test pinned

	test("reports a missing finding without stopping the rest of the selection", async () => {
		const outcome = await bulkMatchFindings({
			libraryId: "lib-1",
			metadataId: "meta-1",
			filePaths: [paths[0] ?? "", "/media/Missing.mkv"],
		});

		expect(outcome.results).toEqual([
			{ id: paths[0], status: "ok", mediaFileId: expect.any(String) },
			{ id: "/media/Missing.mkv", status: "error", code: "admin.curation.finding_not_found" },
		]);
		expect(await mediaFilePaths()).toEqual([paths[0]]);
	});

	test("refuses a selection past the bound with a stable code", async () => {
		const selection = Array.from({ length: 51 }, (_, index) => `/media/f${index}.mkv`);

		await expect(bulkMatchFindings({ libraryId: "lib-1", metadataId: "meta-1", filePaths: selection })).rejects.toMatchObject({
			code: "admin.curation.too_many_ids",
			params: { count: 51, limit: 50 },
		});
		expect(await mediaFilePaths()).toEqual([]);
		expect(await auditResourceTypes()).toEqual([]);
	});

	test("refuses metadata from another library type with a stable code", async () => {
		await expect(bulkMatchFindings({ libraryId: "lib-1", metadataId: "meta-tv", filePaths: [paths[0] ?? ""] })).rejects.toMatchObject({
			code: "admin.curation.foreign_metadata",
		});
	});

	test("previews the selection without importing or auditing it", async () => {
		const outcome = await bulkMatchFindings({ libraryId: "lib-1", metadataId: "meta-1", filePaths: paths, dryRun: true });

		expect(outcome.results).toEqual([
			{ id: paths[0], status: "wouldApply", mediaFileId: null },
			{ id: paths[1], status: "wouldApply", mediaFileId: null },
		]);
		expect(outcome.dryRun).toBe(true);
		expect(await mediaFilePaths()).toEqual([]);
		expect(await db.client().select().from(schema.scanFindings)).toHaveLength(2);
		expect(await auditResourceTypes()).toEqual([]);
	});
});

describe("curator blocked paths", () => {
	test("persists a blocked directory and keeps its descendants out of the scan", async () => {
		const outcome = await setBlockedPaths({ libraryId: "lib-1", paths: ["/media/Alpha (2020)"], blocked: true });

		expect(outcome.changedPaths).toEqual(["/media/Alpha (2020)"]);
		expect(await scanBlockedPathsRepository.list("lib-1")).toEqual(["/media/Alpha (2020)"]);
		expect(await scanBlockedPathsRepository.filterUnblocked("lib-1", paths)).toEqual([paths[1]]);
		await waitFor(async () => (await auditResourceTypes()).includes("curation_block"));
	});

	test("unblocking a directory lets its descendants be scanned again", async () => {
		await setBlockedPaths({ libraryId: "lib-1", paths: ["/media/Alpha (2020)"], blocked: true });

		const outcome = await setBlockedPaths({ libraryId: "lib-1", paths: ["/media/Alpha (2020)"], blocked: false });

		expect(outcome.changedPaths).toEqual(["/media/Alpha (2020)"]);
		expect(await scanBlockedPathsRepository.list("lib-1")).toEqual([]);
		expect(await scanBlockedPathsRepository.filterUnblocked("lib-1", paths)).toEqual(paths);
	});

	test("a dry run reports the change without writing it", async () => {
		const outcome = await setBlockedPaths({ libraryId: "lib-1", paths: paths, blocked: true, dryRun: true });

		expect(outcome.changedPaths).toEqual(paths);
		expect(await scanBlockedPathsRepository.list("lib-1")).toEqual([]);
		expect(await auditResourceTypes()).toEqual([]);
	});
});

describe("curator findings from every source", () => {
	test("lists decode findings with FFmpeg's messages and filters the queue by source", async () => {
		await db
			.client()
			.insert(schema.scanFindings)
			.values({
				libraryId: "lib-1",
				filePath: paths[0],
				fileName: "Alpha (2020).mkv",
				source: "decode",
				reason: "decode_errors",
				detail: JSON.stringify("[h264 @ 0x1] error while decoding MB 3 4"),
			});

		const decode = await listFindings({ source: "decode" });
		expect(decode.data).toEqual([
			{
				libraryId: "lib-1",
				filePath: paths[0],
				fileName: "Alpha (2020).mkv",
				source: "decode",
				reason: "decode_errors",
				status: "active",
				blocked: false,
				mediaFileId: null,
				suspect: null,
				decodeErrors: "[h264 @ 0x1] error while decoding MB 3 4",
			},
		]);
		expect((await listFindings({})).total).toBe(3);
	});
});

describe("curator ignore", () => {
	test("ignores and restores findings of one source and reports a path without one", async () => {
		const ignored = await setFindingsIgnored({
			libraryId: "lib-1",
			source: "scan",
			filePaths: [paths[0], "/media/missing.mkv"],
			ignored: true,
		});

		expect(ignored.results).toEqual([
			{ id: paths[0], status: "ok" },
			{ id: "/media/missing.mkv", status: "error", code: "admin.curation.finding_not_found" },
		]);
		expect((await listFindings({ status: "ignored" })).data.map((item) => item.filePath)).toEqual([paths[0]]);

		await setFindingsIgnored({ libraryId: "lib-1", source: "scan", filePaths: [paths[0]], ignored: false });
		expect((await listFindings({ status: "ignored" })).total).toBe(0);
	});

	test("ignoring an audit finding leaves the scan finding of the same path active", async () => {
		await db.client().insert(schema.scanFindings).values({
			libraryId: "lib-1",
			filePath: paths[0],
			fileName: "Alpha (2020).mkv",
			source: "audit",
			reason: "suspect_match",
			detail: null,
		});

		await setFindingsIgnored({ libraryId: "lib-1", source: "audit", filePaths: [paths[0]], ignored: true });

		const active = await listFindings({ status: "active" });
		expect(active.data.map((item) => `${item.source}:${item.filePath}`)).toEqual([`scan:${paths[0]}`, `scan:${paths[1]}`]);
	});
});

describe("curator candidate search", () => {
	test("searches the parsed title and year of a no-match finding", async () => {
		const providers = [{ providerId: "tmdb", results: [{ externalId: "603", title: "Alpha", releaseDate: "2020-05-01" }] }];
		const search = stubMethod(providerService, "search", () => Promise.resolve(providers));
		stubs.push(search);

		const response = await getFindingCandidates("lib-1", paths[0]);

		expect(search.calls).toEqual([[{ type: "movie", title: "Alpha", year: 2020 }]]);
		expect(response).toEqual({ searchTitle: "Alpha", searchYear: 2020, candidates: providers });
	});

	test("does not search a finding that failed for another reason", async () => {
		await db.client().insert(schema.scanFindings).values({
			libraryId: "lib-1",
			filePath: "/media/Gamma.2019.mkv",
			fileName: "Gamma.2019.mkv",
			reason: "probe_failed",
		});
		const search = stubMethod(providerService, "search", () => Promise.resolve([]));
		stubs.push(search);

		const response = await getFindingCandidates("lib-1", "/media/Gamma.2019.mkv");

		expect(search.calls).toEqual([]);
		expect(response).toEqual({ searchTitle: "Gamma", searchYear: 2019, candidates: [] });
	});

	test("refuses a path that has no scan finding", async () => {
		await expect(getFindingCandidates("lib-1", "/media/missing.mkv")).rejects.toMatchObject({ code: "entity.not_found" });
	});
});
