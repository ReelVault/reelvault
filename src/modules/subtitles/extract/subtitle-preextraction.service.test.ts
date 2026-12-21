import { describe, expect, test } from "bun:test";

import { MIB } from "@/utils/bytes/bytes.utils";

import {
	type CandidateWalkCursor,
	type PreExtractCandidate,
	preExtractTextSubtitles,
	type SubtitlePreExtractionDependencies,
} from "./subtitle-preextraction.service";

function harness(
	candidates: PreExtractCandidate[],
	overrides: Partial<SubtitlePreExtractionDependencies> = {},
): { dependencies: SubtitlePreExtractionDependencies; extractedIds: string[]; cursor: CandidateWalkCursor } {
	const extractedIds: string[] = [];
	const cursor: CandidateWalkCursor = { position: undefined };
	const dependencies: SubtitlePreExtractionDependencies = {
		findCandidates: async () => candidates,
		resolveMediaFilePath: (mediaFilePath) => Promise.resolve(mediaFilePath),
		scanCachedVtt: async () => ({ paths: new Set<string>(), bytes: 0 }),
		vttLocationsFor: () => ({
			locationsFor: (id) => {
				const location = { path: `${id}.vtt`, root: "" };

				return { locations: [location], sidecar: location };
			},
		}),
		hasSidecarCachedVtt: async () => false,
		extract: (id) => {
			extractedIds.push(id);

			return Promise.resolve(null);
		},
		getConcurrency: () => 2,
		cursor,
		...overrides,
	};

	return { dependencies, extractedIds, cursor };
}

function embedded(id: string, format = "subrip", mediaFileId = "file-1"): PreExtractCandidate {
	return { id, mediaFileId, streamIndex: 5, format, mediaFilePath: mediaFileId === "missing" ? null : `/media/${mediaFileId}.mkv` };
}

/** Keyset page over candidates already in the repository's (mediaFileId, streamIndex, id) order. */
function keysetPages(candidates: PreExtractCandidate[]): SubtitlePreExtractionDependencies["findCandidates"] {
	const stream = (value: number | null) => value ?? -1;

	return (limit, after) => {
		if (!after) return Promise.resolve(candidates.slice(0, limit));
		let start = candidates.findIndex(
			(candidate) =>
				candidate.mediaFileId > after.mediaFileId ||
				(candidate.mediaFileId === after.mediaFileId && stream(candidate.streamIndex) > stream(after.streamIndex)) ||
				(candidate.mediaFileId === after.mediaFileId &&
					stream(candidate.streamIndex) === stream(after.streamIndex) &&
					candidate.id > after.id),
		);
		if (start < 0) start = candidates.length;

		return Promise.resolve(candidates.slice(start, start + limit));
	};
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
			hasSidecarCachedVtt: async (location) => location.path === "sidecar-1.vtt",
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

describe("subtitle pre-extraction library confinement", () => {
	test("skips a candidate whose media path cannot be confined to an active library", async () => {
		const resolvedFiles: string[] = [];
		const { dependencies, extractedIds } = harness([embedded("text-1"), embedded("escaped-1", "subrip", "escaped")], {
			resolveMediaFilePath: (mediaFilePath) => Promise.resolve(mediaFilePath.includes("escaped") ? undefined : mediaFilePath),
			vttLocationsFor: (mediaFilePath) => {
				resolvedFiles.push(mediaFilePath);

				return {
					locationsFor: (id) => {
						const location = { path: `${id}.vtt`, root: "" };

						return { locations: [location], sidecar: location };
					},
				};
			},
		});

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual(["text-1"]);
		expect(resolvedFiles).toEqual(["/media/file-1.mkv"]);
		expect(result).toEqual({ extracted: 1, skipped: 1 });
	});

	test("resolves one confined media path per media file however many tracks share it", async () => {
		const resolved: string[] = [];
		const { dependencies } = harness(
			[embedded("a1"), embedded("a2"), embedded("a3"), embedded("b1", "subrip", "file-2"), embedded("b2", "subrip", "file-2")],
			{
				resolveMediaFilePath: (mediaFilePath) => {
					resolved.push(mediaFilePath);

					return Promise.resolve(mediaFilePath);
				},
			},
		);

		await preExtractTextSubtitles(dependencies);

		expect(resolved).toEqual(["/media/file-1.mkv", "/media/file-2.mkv"]);
	});
});

describe("resuming the candidate walk across passes", () => {
	test("reaches uncached tracks past the scan limit on the next pass and resumes after the last scanned one", async () => {
		const candidates = Array.from({ length: 2200 }, (_, index) =>
			embedded(`text-${index}`, "subrip", `file-${String(index).padStart(4, "0")}`),
		);
		const cached = new Set(Array.from({ length: 2000 }, (_, index) => `text-${index}.vtt`));
		const { dependencies, extractedIds } = harness(candidates, {
			findCandidates: keysetPages(candidates),
			scanCachedVtt: async () => ({ paths: new Set(cached), bytes: 0 }),
			extract: (id) => {
				cached.add(`${id}.vtt`);
				extractedIds.push(id);

				return Promise.resolve(null);
			},
		});

		const first = await preExtractTextSubtitles(dependencies);
		const second = await preExtractTextSubtitles(dependencies);
		const third = await preExtractTextSubtitles(dependencies);

		expect(first.extracted).toBe(0);
		expect(second.extracted).toBe(8);
		expect(third.extracted).toBe(8);
		expect(extractedIds.toSorted()).toEqual(Array.from({ length: 16 }, (_, index) => `text-${2000 + index}`).toSorted());
	});

	test("starts the walk over after the last candidate, so an evicted rendition is retried", async () => {
		const candidates = [embedded("text-1"), embedded("text-2")];
		const cached = new Set(["text-1.vtt", "text-2.vtt"]);
		const { dependencies, extractedIds } = harness(candidates, {
			findCandidates: keysetPages(candidates),
			scanCachedVtt: async () => ({ paths: new Set(cached), bytes: 0 }),
		});

		await preExtractTextSubtitles(dependencies);
		cached.delete("text-1.vtt");
		await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual(["text-1"]);
	});
});

describe("bounded embedded subtitle pre-extraction budgets and repeated files", () => {
	test("extracts all three tracks of one file when the cache is empty", async () => {
		const { dependencies, extractedIds } = harness([embedded("text-1"), embedded("text-2"), embedded("text-3")]);

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual(["text-1", "text-2", "text-3"]);
		expect(result).toEqual({ extracted: 3, skipped: 0 });
	});

	test("resolves each media file's locations once per pass however many of its tracks are candidates", async () => {
		const resolvedFiles: string[] = [];
		const { dependencies, extractedIds } = harness(
			[
				embedded("a1"),
				embedded("a2"),
				embedded("a3"),
				embedded("b1", "subrip", "file-2"),
				embedded("b2", "subrip", "file-2"),
				embedded("b3", "subrip", "file-2"),
			],
			{
				vttLocationsFor: (mediaFilePath) => {
					resolvedFiles.push(mediaFilePath);

					return {
						locationsFor: (id) => {
							const location = { path: `${id}.vtt`, root: "" };

							return { locations: [location], sidecar: location };
						},
					};
				},
			},
		);

		const result = await preExtractTextSubtitles(dependencies);

		expect(resolvedFiles).toEqual(["/media/file-1.mkv", "/media/file-2.mkv"]);
		expect(extractedIds.toSorted()).toEqual(["a1", "a2", "a3", "b1", "b2", "b3"]);
		expect(result).toEqual({ extracted: 6, skipped: 0 });
	});

	test("skips one index-hit and one sidecar-hit track per repeated media file", async () => {
		const { dependencies, extractedIds } = harness(
			[
				embedded("a1"),
				embedded("a2"),
				embedded("a3"),
				embedded("b1", "subrip", "file-2"),
				embedded("b2", "subrip", "file-2"),
				embedded("b3", "subrip", "file-2"),
			],
			{
				scanCachedVtt: async () => ({ paths: new Set(["a2.vtt", "b2.vtt"]), bytes: 0 }),
				hasSidecarCachedVtt: async (location) => location.path === "a3.vtt" || location.path === "b3.vtt",
			},
		);

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds.toSorted()).toEqual(["a1", "b1"]);
		expect(result).toEqual({ extracted: 2, skipped: 4 });
	});

	test("skips the whole pass when the VTT disk budget is one byte over", async () => {
		const { dependencies, extractedIds } = harness([embedded("text-1")], {
			scanCachedVtt: async () => ({ paths: new Set<string>(), bytes: 128 * MIB + 1 }),
		});

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual([]);
		expect(result).toEqual({ extracted: 0, skipped: 200 });
	});

	test("extracts a track when the VTT disk budget is one byte under", async () => {
		const { dependencies, extractedIds } = harness([embedded("text-1")], {
			scanCachedVtt: async () => ({ paths: new Set<string>(), bytes: 128 * MIB - 1 }),
		});

		const result = await preExtractTextSubtitles(dependencies);

		expect(extractedIds).toEqual(["text-1"]);
		expect(result).toEqual({ extracted: 1, skipped: 0 });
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
