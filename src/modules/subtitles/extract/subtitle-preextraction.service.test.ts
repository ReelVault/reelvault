import { describe, expect, test } from "bun:test";
import { MIB } from "@/utils/bytes/bytes.utils";
import {
	type PreExtractCandidate,
	preExtractTextSubtitles,
	type SubtitlePreExtractionDependencies,
} from "./subtitle-preextraction.service";

function harness(
	candidates: PreExtractCandidate[],
	overrides: Partial<SubtitlePreExtractionDependencies> = {},
): { dependencies: SubtitlePreExtractionDependencies; extractedIds: string[] } {
	const extractedIds: string[] = [];
	const dependencies: SubtitlePreExtractionDependencies = {
		findCandidates: async () => candidates,
		scanCachedVtt: async () => ({ paths: new Set<string>(), bytes: 0 }),
		vttLocations: (id) => [`${id}.vtt`],
		hasSidecarCachedVtt: async () => false,
		extract: (id) => {
			extractedIds.push(id);

			return Promise.resolve(null);
		},
		getConcurrency: () => 2,
		...overrides,
	};

	return { dependencies, extractedIds };
}

function embedded(id: string, format = "subrip", mediaFileId = "file-1"): PreExtractCandidate {
	return { id, mediaFileId, streamIndex: 5, format, mediaFilePath: mediaFileId === "missing" ? null : `/media/${mediaFileId}.mkv` };
}

describe("bounded embedded subtitle pre-extraction", () => {
	test("extracts text tracks and skips bitmap formats, cached files and missing media", async () => {
		const { dependencies, extractedIds } = harness(
			[
				embedded("text-1"),
				embedded("pgs-1", "hdmv_pgs_subtitle"),
				embedded("dvd-1", "dvd_subtitle"),
				embedded("png-1", "png"),
				embedded("cached-1"),
				embedded("gone-1", "subrip", "missing"),
			],
			{ scanCachedVtt: async () => ({ paths: new Set(["cached-1.vtt"]), bytes: 0 }) },
		);

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual(["text-1"]);
		expect(result).toEqual({ extracted: 1, skipped: 5 });
	});

	test("skips a track whose rendition only the sidecar probe finds", async () => {
		const { dependencies, extractedIds } = harness([embedded("text-1"), embedded("sidecar-1")], {
			hasSidecarCachedVtt: async (id) => id === "sidecar-1",
		});

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual(["text-1"]);
		expect(result).toEqual({ extracted: 1, skipped: 1 });
	});

	test("caps one pass at eight tracks even with two hundred candidates", async () => {
		const candidates = Array.from({ length: 200 }, (_, index) => embedded(`text-${index}`));
		const { dependencies, extractedIds } = harness(candidates);

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual(Array.from({ length: 8 }, (_, index) => `text-${index}`).toSorted());
		expect(result.extracted).toBe(8);
	});

	test("skips the whole pass when the VTT disk budget is full", async () => {
		const { dependencies, extractedIds } = harness([embedded("text-1")], {
			scanCachedVtt: async () => ({ paths: new Set<string>(), bytes: 128 * MIB }),
		});

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual([]);
		expect(result).toEqual({ extracted: 0, skipped: 200 });
	});

	test("a full budget stops the next pass after the first eight tracks were warmed", async () => {
		let cachedBytes = 0;
		const { dependencies, extractedIds } = harness(
			Array.from({ length: 12 }, (_, index) => embedded(`text-${index}`)),
			{ scanCachedVtt: async () => ({ paths: new Set<string>(), bytes: cachedBytes }) },
		);

		const first = await preExtractTextSubtitles(dependencies);
		cachedBytes = 128 * MIB;
		const second = await preExtractTextSubtitles(dependencies);

		expect(first.extracted).toBe(8);
		expect(extractedIds).toEqual(Array.from({ length: 8 }, (_, index) => `text-${index}`));
		expect(second).toEqual({ extracted: 0, skipped: 200 });
	});

	test("a second pass extracts the tracks left uncached by the first", async () => {
		const cached = new Set<string>();
		const { dependencies, extractedIds } = harness(
			Array.from({ length: 12 }, (_, index) => embedded(`text-${index}`)),
			{
				scanCachedVtt: async () => ({ paths: new Set([...cached].map((id) => `${id}.vtt`)), bytes: 0 }),
				extract: (id) => {
					cached.add(id);
					extractedIds.push(id);

					return Promise.resolve(null);
				},
			},
		);

		await preExtractTextSubtitles(dependencies);
		await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual(Array.from({ length: 12 }, (_, index) => `text-${index}`));
	});

	test("an aborted pass does not start another extraction", async () => {
		const { dependencies, extractedIds } = harness(Array.from({ length: 8 }, (_, index) => embedded(`text-${index}`)));
		const controller = new AbortController();
		controller.abort();

		await expect(preExtractTextSubtitles(dependencies, controller.signal)).rejects.toMatchObject({ name: "CancellationError" });
		expect(extractedIds).toEqual([]);
	});
});

describe("batched embedded subtitle pre-extraction", () => {
	test("groups text tracks of one media file into a single batch and skips bitmap tracks", async () => {
		const batches: Array<{ mediaFilePath: string; ids: string[]; streamIndexes: number[] }> = [];
		const { dependencies } = harness(
			[
				{ id: "a", mediaFileId: "file-1", streamIndex: 2, format: "subrip", mediaFilePath: "/media/file-1.mkv" },
				{ id: "b", mediaFileId: "file-1", streamIndex: 5, format: "subrip", mediaFilePath: "/media/file-1.mkv" },
				{ id: "c", mediaFileId: "file-2", streamIndex: 3, format: "mov_text", mediaFilePath: "/media/file-2.mkv" },
				{ id: "d", mediaFileId: "file-1", streamIndex: 7, format: "hdmv_pgs_subtitle", mediaFilePath: "/media/file-1.mkv" },
			],
			{
				extractBatch: (mediaFilePath, tracks) => {
					batches.push({
						mediaFilePath,
						ids: tracks.map((track) => track.subtitleId),
						streamIndexes: tracks.map((track) => track.streamIndex),
					});

					return Promise.resolve(tracks.map((track) => ({ subtitleId: track.subtitleId, status: "extracted" as const, content: null })));
				},
			},
		);

		const result = await preExtractTextSubtitles(dependencies);

		expect(batches).toHaveLength(2);
		expect(batches.find((batch) => batch.mediaFilePath === "/media/file-1.mkv")).toEqual({
			mediaFilePath: "/media/file-1.mkv",
			ids: ["a", "b"],
			streamIndexes: [2, 5],
		});
		expect(batches.find((batch) => batch.mediaFilePath === "/media/file-2.mkv")).toEqual({
			mediaFilePath: "/media/file-2.mkv",
			ids: ["c"],
			streamIndexes: [3],
		});
		expect(result).toEqual({ extracted: 3, skipped: 1 });
	});
});
