import { describe, expect, test } from "bun:test";
import { MIB } from "@/utils/bytes.utils";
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
		findMediaFilePath: async (mediaFileId) => (mediaFileId === "missing" ? null : `/media/${mediaFileId}.mkv`),
		hasCachedVtt: async () => false,
		extract: (id) => {
			extractedIds.push(id);

			return Promise.resolve(null);
		},
		cachedVttBytes: async () => 0,
		getConcurrency: () => 2,
		...overrides,
	};

	return { dependencies, extractedIds };
}

function embedded(id: string, format = "subrip", mediaFileId = "file-1"): PreExtractCandidate {
	return { id, mediaFileId, streamIndex: 5, format };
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
			{ hasCachedVtt: async (id) => id === "cached-1" },
		);

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual(["text-1"]);
		expect(result).toEqual({ extracted: 1, skipped: 5 });
	});

	test("caps one pass at eight tracks even with two hundred candidates", async () => {
		const candidates = Array.from({ length: 200 }, (_, index) => embedded(`text-${index}`));
		const { dependencies, extractedIds } = harness(candidates);

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual(Array.from({ length: 8 }, (_, index) => `text-${index}`).toSorted());
		expect(result.extracted).toBe(8);
	});

	test("skips the whole pass when the VTT disk budget is full", async () => {
		const { dependencies, extractedIds } = harness([embedded("text-1")], { cachedVttBytes: async () => 128 * MIB });

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual([]);
		expect(result).toEqual({ extracted: 0, skipped: 200 });
	});

	test("an aborted pass does not start another extraction", async () => {
		const { dependencies, extractedIds } = harness(Array.from({ length: 8 }, (_, index) => embedded(`text-${index}`)));
		const controller = new AbortController();
		controller.abort();

		await expect(preExtractTextSubtitles(dependencies, controller.signal)).rejects.toMatchObject({ name: "CancellationError" });
		expect(extractedIds).toEqual([]);
	});
});
