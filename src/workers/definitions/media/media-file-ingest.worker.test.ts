import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import type { ProcessedMediaFileWithMarkers } from "@/modules/scanner/scanner.types";
import { DomainError } from "@/utils/errors/domain.errors";
import type { LocalLibraryWithRelations } from "@/utils/media/library.types";
import type { MediaFileIngestTaskDependencies } from "./media-file-ingest/media-file-ingest.types";
import { ingestMediaFileTask } from "./media-file-ingest.worker";

// Trickplay follows system settings; pin both flags so the expected side effects do not depend on defaults.
beforeEach(() => {
	systemSettingsStore.setRuntimeValue("trickplay.enabled", true);
	systemSettingsStore.setRuntimeValue("trickplay.autoOnRefresh", true);
});

afterEach(() => systemSettingsStore.clearRuntimeValues());

function createMockLibrary(overrides: Partial<LocalLibraryWithRelations> = {}): LocalLibraryWithRelations {
	return {
		id: "library-1",
		name: "Movies",
		type: "movies",
		sortOrder: 0,
		imageId: null,
		icon: null,
		metadataStorageMode: "database",
		sidecarFlavor: "reelvault",
		metadataLanguage: null,
		scanTimeoutMinutes: null,
		paths: [],
		mediaFiles: [],
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		...overrides,
	};
}

function createMockProcessedFile(overrides: Partial<ProcessedMediaFileWithMarkers> = {}): ProcessedMediaFileWithMarkers {
	return {
		metadataId: "metadata-1",
		movieId: "movie-1",
		episodeId: null,
		filePath: "/media/movie.mkv",
		fileName: "movie.mkv",
		formatName: "matroska",
		duration: 3600,
		size: 1000,
		sourceMtimeMs: 12345,
		bitRate: 5000,
		source: null,
		edition: null,
		qualityTag: null,
		isEnabled: true,
		isDefault: true,
		videoStreams: [],
		audioStreams: [],
		subtitles: [],
		automaticMarkers: [],
		...overrides,
	};
}

interface MultiEpisodeHarness {
	calls: string[];
	discovered: Array<{ mediaFileId: string; correlationId: string | undefined }>;
	identified: Array<{ mediaFileId: string; metadataId: string; correlationId: string | undefined }>;
	dependencies: MediaFileIngestTaskDependencies;
}

function createMultiEpisodeHarness(failMetadataId?: string): MultiEpisodeHarness {
	const calls: string[] = [];
	const discovered: MultiEpisodeHarness["discovered"] = [];
	const identified: MultiEpisodeHarness["identified"] = [];
	const dependencies: MediaFileIngestTaskDependencies = {
		findLibrary: () => Promise.resolve(createMockLibrary({ id: "library-1" })),
		processFile: () =>
			Promise.resolve(
				createMockProcessedFile({
					metadataId: "metadata-1",
					movieId: null,
					episodeId: "episode-1",
					additionalTargets: [
						{ metadataId: "metadata-2", movieId: null, episodeId: "episode-2" },
						{ metadataId: "metadata-3", movieId: null, episodeId: "episode-3" },
					],
				}),
			),
		upsertScanFinding: () => Promise.resolve(),
		deleteScanFinding: () => {
			calls.push("clearFinding");

			return Promise.resolve();
		},
		createMediaFile: (data) => {
			calls.push(`persist:${data.metadataId}`);
			if (data.metadataId === failMetadataId) return Promise.reject(new Error("episode row failed"));

			return Promise.resolve({ mediaFile: { id: `media-${data.metadataId}` }, created: true });
		},
		importSidecarSubtitles: (mediaFileId) => {
			calls.push(`subtitles:${mediaFileId}`);

			return Promise.resolve(0);
		},
		findMediaByPaths: () => Promise.resolve([]),
		saveSidecars: (_library, mediaFiles) => {
			calls.push(`sidecars:${mediaFiles[0]?.metadataId}`);

			return Promise.resolve();
		},
		emitMediaDiscovered: (payload) => {
			calls.push(`discovered:${payload.mediaFileId}`);
			discovered.push({ mediaFileId: payload.mediaFileId, correlationId: payload.correlationId });

			return Promise.resolve();
		},
		emitMediaIdentified: (payload) => {
			calls.push(`identified:${payload.mediaFileId}`);
			identified.push({ mediaFileId: payload.mediaFileId, metadataId: payload.metadataId, correlationId: payload.correlationId });

			return Promise.resolve();
		},
		enqueueAnalysis: (data) => {
			calls.push(`analysis:${data.mediaFileId}`);

			return Promise.resolve({ id: `analysis-${data.mediaFileId}` });
		},
		enqueueTrickplayGeneration: (mediaFileId) => {
			calls.push(`trickplay:${mediaFileId}`);

			return Promise.resolve({ id: `trickplay-${mediaFileId}` });
		},
	};

	return { calls, discovered, identified, dependencies };
}

function createGatedHarness(options: {
	hasSubscribers: (event: "media.file.discovered" | "media.file.identified") => boolean;
	created: boolean;
	progress?: { sidecarWritten: boolean; discoveredEmitted: boolean };
}): {
	calls: string[];
	discovered: unknown[];
	identified: unknown[];
	queriedEvents: string[];
	dependencies: MediaFileIngestTaskDependencies;
} {
	const calls: string[] = [];
	const discovered: unknown[] = [];
	const identified: unknown[] = [];
	const queriedEvents: string[] = [];
	const progress = options.progress;
	const dependencies: MediaFileIngestTaskDependencies = {
		findLibrary: () => Promise.resolve(createMockLibrary({ id: "library-1" })),
		processFile: () => Promise.resolve(createMockProcessedFile({ metadataId: "metadata-1" })),
		upsertScanFinding: () => Promise.resolve(),
		deleteScanFinding: () => Promise.resolve(),
		createMediaFile: () => {
			calls.push("persist");

			return Promise.resolve({ mediaFile: { id: "media-1" }, created: options.created });
		},
		findMediaByPaths: () => Promise.resolve([]),
		saveSidecars: () => {
			calls.push("sidecars");

			return Promise.resolve();
		},
		hasSubscribers: (event) => {
			queriedEvents.push(event);

			return options.hasSubscribers(event);
		},
		emitMediaDiscovered: (payload) => {
			calls.push("discovered");
			discovered.push(payload);

			return Promise.resolve();
		},
		emitMediaIdentified: (payload) => {
			calls.push("identified");
			identified.push(payload);

			return Promise.resolve();
		},
		markSidecarWritten: () => {
			calls.push("markSidecar");

			return Promise.resolve();
		},
		markDiscoveredEmitted: () => {
			calls.push("markDiscovered");

			return Promise.resolve();
		},
		enqueueAnalysis: () => {
			calls.push("analysis");

			return Promise.resolve({ id: "analysis-1" });
		},
		enqueueTrickplayGeneration: () => Promise.resolve({ id: "trickplay-1" }),
	};

	if (progress) {
		dependencies.readIngestProgress = () => {
			calls.push("progress");

			return Promise.resolve(progress);
		};
	}

	return { calls, discovered, identified, queriedEvents, dependencies };
}

describe("media-file-ingest worker", () => {
	test("persists one ingested file before scheduling its analysis", async () => {
		const calls: string[] = [];
		const dependencies: MediaFileIngestTaskDependencies = {
			findLibrary: () => Promise.resolve(createMockLibrary({ id: "library-1" })),
			processFile: (_type, _filePath, _skipExistingLookup, options) => {
				calls.push(`process:${options?.scheduling?.dependsOnTaskIds?.join(",")}`);

				return Promise.resolve(createMockProcessedFile({ metadataId: "metadata-1" }));
			},
			upsertScanFinding: () => {
				calls.push("recordFinding");

				return Promise.resolve();
			},
			deleteScanFinding: () => {
				calls.push("clearFinding");

				return Promise.resolve();
			},
			createMediaFile: () => {
				calls.push("persist");

				return Promise.resolve({ mediaFile: { id: "media-1" }, created: true });
			},
			findMediaByPaths: () =>
				Promise.resolve([{ filePath: "/media/movie.mkv", metadataId: "metadata-1", movieId: "movie-1", episodeId: null }]),
			saveSidecars: () => {
				calls.push("sidecars");

				return Promise.resolve();
			},
			emitMediaDiscovered: () => {
				calls.push("discovered");

				return Promise.resolve();
			},
			emitMediaIdentified: () => {
				calls.push("identified");

				return Promise.resolve();
			},
			enqueueAnalysis: (_data, options) => {
				calls.push(`analysis:${options?.dependsOnTaskIds?.join(",")}`);

				return Promise.resolve({ id: "analysis-1" });
			},
			enqueueTrickplayGeneration: (_mediaFileId: string) => {
				calls.push("trickplay");

				return Promise.resolve({ id: "trickplay-1" });
			},
		};

		await expect(
			ingestMediaFileTask(
				{ libraryId: "library-1", libraryType: "movie", filePath: "/media/movie.mkv", fromFinding: true },
				{},
				dependencies,
				{
					operationId: "operation-1",
					taskId: "ingest-1",
				},
			),
		).resolves.toMatchObject({ mediaFileId: "media-1", created: true, analysisTaskId: "analysis-1" });

		expect(calls).toEqual([
			"process:ingest-1",
			"persist",
			"clearFinding",
			"trickplay",
			"sidecars",
			"discovered",
			"identified",
			"analysis:ingest-1",
		]);
	});
});

describe("media-file-ingest worker: threaded policy entries", () => {
	test("threads the loaded library's recognition and NFO policy fields with inactive paths dropped", async () => {
		const captured: unknown[] = [];
		const library = createMockLibrary({
			recognitionStrategy: "movies_first",
			nfoLookupDepth: 4,
			nfoCaseInsensitive: true,
			paths: [
				{
					id: "path-1",
					libraryId: "library-1",
					stableKey: "stable-1",
					path: "/media/movies",
					isActive: true,
					metadataStorageMode: null,
					recognitionStrategy: "name_only",
					nfoLookupDepth: 2,
					nfoCaseInsensitive: false,
					createdAt: new Date(0).toISOString(),
					updatedAt: new Date(0).toISOString(),
				},
				{
					id: "path-2",
					libraryId: "library-1",
					stableKey: "stable-2",
					path: "/media/disabled",
					isActive: false,
					metadataStorageMode: null,
					recognitionStrategy: "series_first",
					createdAt: new Date(0).toISOString(),
					updatedAt: new Date(0).toISOString(),
				},
			],
		});
		const dependencies: MediaFileIngestTaskDependencies = {
			findLibrary: () => Promise.resolve(library),
			processFile: (_type, _filePath, _skipExistingLookup, options) => {
				captured.push(options?.pathPolicyEntries);

				return Promise.resolve(createMockProcessedFile({ metadataId: "metadata-1" }));
			},
			upsertScanFinding: () => Promise.resolve(),
			deleteScanFinding: () => Promise.resolve(),
			createMediaFile: () => Promise.resolve({ mediaFile: { id: "media-1" }, created: true }),
			findMediaByPaths: () => Promise.resolve([]),
			saveSidecars: () => Promise.resolve(),
			emitMediaDiscovered: () => Promise.resolve(),
			emitMediaIdentified: () => Promise.resolve(),
			enqueueAnalysis: () => Promise.resolve({ id: "analysis-1" }),
			enqueueTrickplayGeneration: () => Promise.resolve({ id: "trickplay-1" }),
		};

		await expect(
			ingestMediaFileTask({ libraryId: "library-1", libraryType: "movie", filePath: "/media/movies/movie.mkv" }, {}, dependencies),
		).resolves.toMatchObject({ mediaFileId: "media-1", created: true });

		expect(captured).toEqual([
			[
				{
					id: "path-1",
					libraryId: "library-1",
					path: "/media/movies",
					isActive: true,
					recognitionStrategy: "name_only",
					nfoLookupDepth: 2,
					nfoCaseInsensitive: false,
					libraryRecognitionStrategy: "movies_first",
					libraryNfoLookupDepth: 4,
					libraryNfoCaseInsensitive: true,
				},
			],
		]);
	});
});

describe("media-file-ingest worker: cached policy arrays", () => {
	test("tasks on the same loaded library reuse the same policy and path arrays", async () => {
		const capturedEntries: unknown[] = [];
		const capturedPaths: unknown[] = [];
		const library = createMockLibrary({
			recognitionStrategy: "movies_first",
			nfoLookupDepth: 4,
			paths: [
				{
					id: "path-1",
					libraryId: "library-1",
					stableKey: "stable-1",
					path: "/media/movies",
					isActive: true,
					metadataStorageMode: null,
					recognitionStrategy: "name_only",
					nfoLookupDepth: 2,
					createdAt: new Date(0).toISOString(),
					updatedAt: new Date(0).toISOString(),
				},
				{
					id: "path-2",
					libraryId: "library-1",
					stableKey: "stable-2",
					path: "/media/disabled",
					isActive: false,
					metadataStorageMode: null,
					createdAt: new Date(0).toISOString(),
					updatedAt: new Date(0).toISOString(),
				},
			],
		});
		const dependencies: MediaFileIngestTaskDependencies = {
			findLibrary: () => Promise.resolve(library),
			processFile: (_type, _filePath, _skipExistingLookup, options) => {
				capturedEntries.push(options?.pathPolicyEntries);
				capturedPaths.push(options?.libraryPaths);

				return Promise.resolve(createMockProcessedFile({ metadataId: "metadata-1" }));
			},
			upsertScanFinding: () => Promise.resolve(),
			deleteScanFinding: () => Promise.resolve(),
			createMediaFile: () => Promise.resolve({ mediaFile: { id: "media-1" }, created: true }),
			findMediaByPaths: () => Promise.resolve([]),
			saveSidecars: () => Promise.resolve(),
			emitMediaDiscovered: () => Promise.resolve(),
			emitMediaIdentified: () => Promise.resolve(),
			enqueueAnalysis: () => Promise.resolve({ id: "analysis-1" }),
			enqueueTrickplayGeneration: () => Promise.resolve({ id: "trickplay-1" }),
		};

		// awaits: sequential — the second task must observe the first task's cached arrays
		await ingestMediaFileTask({ libraryId: "library-1", libraryType: "movie", filePath: "/media/movies/movie.mkv" }, {}, dependencies);
		await ingestMediaFileTask({ libraryId: "library-1", libraryType: "movie", filePath: "/media/movies/other.mkv" }, {}, dependencies);

		expect(capturedEntries[1]).toBe(capturedEntries[0]);
		expect(capturedPaths[1]).toBe(capturedPaths[0]);
		expect(capturedPaths[0]).toEqual(["/media/movies", "/media/disabled"]);
		expect(capturedEntries[0]).toEqual([
			{
				id: "path-1",
				libraryId: "library-1",
				path: "/media/movies",
				isActive: true,
				recognitionStrategy: "name_only",
				nfoLookupDepth: 2,
				nfoCaseInsensitive: null,
				libraryRecognitionStrategy: "movies_first",
				libraryNfoLookupDepth: 4,
				libraryNfoCaseInsensitive: null,
			},
		]);
	});
});

describe("media-file-ingest worker: scan finding on failure", () => {
	test("keeps the scan finding when the media file cannot be persisted", async () => {
		const harness = createMultiEpisodeHarness();
		const insertError = new DomainError("internal", "Media file insert failed", { code: "media_file.insert_failed" });
		const dependencies: MediaFileIngestTaskDependencies = {
			...harness.dependencies,
			createMediaFile: () => Promise.reject(insertError),
		};

		await expect(
			ingestMediaFileTask(
				{ libraryId: "library-1", libraryType: "movie", filePath: "/media/movie.mkv", fromFinding: true },
				{},
				dependencies,
			),
		).rejects.toMatchObject({ category: "internal", code: "media_file.insert_failed" });

		expect(harness.calls).toEqual([]);
	});
});

describe("media-file-ingest worker: fresh ingest", () => {
	test("leaves an unrelated scan finding untouched when no finding backed the ingest", async () => {
		const findings = new Map([["library-1:/media/other.mkv", "no_metadata_match"]]);
		const deleted: string[] = [];
		const dependencies: MediaFileIngestTaskDependencies = {
			findLibrary: () => Promise.resolve(createMockLibrary({ id: "library-1" })),
			processFile: () => Promise.resolve(createMockProcessedFile({ metadataId: "metadata-1" })),
			upsertScanFinding: () => Promise.resolve(),
			deleteScanFinding: (libraryId, filePath) => {
				deleted.push(`${libraryId}:${filePath}`);

				return Promise.resolve();
			},
			createMediaFile: () => Promise.resolve({ mediaFile: { id: "media-1" }, created: true }),
			findMediaByPaths: () => Promise.resolve([]),
			saveSidecars: () => Promise.resolve(),
			emitMediaDiscovered: () => Promise.resolve(),
			emitMediaIdentified: () => Promise.resolve(),
			enqueueAnalysis: () => Promise.resolve({ id: "analysis-1" }),
			enqueueTrickplayGeneration: () => Promise.resolve({ id: "trickplay-1" }),
		};

		await expect(
			ingestMediaFileTask({ libraryId: "library-1", libraryType: "movie", filePath: "/media/movie.mkv" }, {}, dependencies),
		).resolves.toMatchObject({ mediaFileId: "media-1", created: true });

		expect(deleted).toEqual([]);
		expect([...findings.entries()]).toEqual([["library-1:/media/other.mkv", "no_metadata_match"]]);
	});
});

describe("media-file-ingest worker: scan finding on skip", () => {
	test("records a scan finding and skips persistence when processing reports a skip reason", async () => {
		const calls: string[] = [];
		const findings: Array<{ libraryId: string; filePath: string; fileName: string; reason: string }> = [];
		const dependencies: MediaFileIngestTaskDependencies = {
			findLibrary: () => Promise.resolve(createMockLibrary({ id: "library-1" })),
			processFile: () => Promise.resolve({ skipReason: "no_metadata_match", fileName: "movie.mkv" }),
			upsertScanFinding: (finding) => {
				calls.push("recordFinding");
				findings.push(finding);

				return Promise.resolve();
			},
			deleteScanFinding: () => {
				calls.push("clearFinding");

				return Promise.resolve();
			},
			createMediaFile: () => {
				calls.push("persist");

				return Promise.resolve({ mediaFile: { id: "media-1" }, created: true });
			},
			findMediaByPaths: () => Promise.resolve([]),
			saveSidecars: () => Promise.resolve(),
			emitMediaDiscovered: () => Promise.resolve(),
			emitMediaIdentified: () => Promise.resolve(),
			enqueueAnalysis: () => Promise.resolve({ id: "analysis-1" }),
			enqueueTrickplayGeneration: () => Promise.resolve({ id: "trickplay-1" }),
		};

		await expect(
			ingestMediaFileTask({ libraryId: "library-1", libraryType: "movie", filePath: "/media/movie.mkv" }, {}, dependencies),
		).resolves.toEqual({
			libraryId: "library-1",
			filePath: "/media/movie.mkv",
			mediaFileId: null,
			created: false,
			skipReason: "no_metadata_match",
		});

		expect(calls).toEqual(["recordFinding"]);
		expect(findings[0]).toEqual({
			libraryId: "library-1",
			filePath: "/media/movie.mkv",
			fileName: "movie.mkv",
			reason: "no_metadata_match",
		});
	});
});

describe("media-file-ingest worker: retry completes missing side effects", () => {
	test("completes missing post-create side effects when retrying an existing file", async () => {
		const calls: string[] = [];
		const dependencies: MediaFileIngestTaskDependencies = {
			findLibrary: () => Promise.resolve(createMockLibrary({ id: "library-1" })),
			processFile: () => Promise.resolve(createMockProcessedFile({ metadataId: "metadata-1" })),
			upsertScanFinding: () => Promise.resolve(),
			deleteScanFinding: () => {
				calls.push("clearFinding");

				return Promise.resolve();
			},
			createMediaFile: () => Promise.resolve({ mediaFile: { id: "media-1" }, created: false }),
			findMediaByPaths: () => Promise.resolve([]),
			saveSidecars: () => {
				calls.push("sidecars");

				return Promise.resolve();
			},
			emitMediaDiscovered: () => {
				calls.push("discovered");

				return Promise.resolve();
			},
			emitMediaIdentified: () => Promise.resolve(),
			readIngestProgress: () => Promise.resolve({ sidecarWritten: false, discoveredEmitted: false }),
			markSidecarWritten: () => {
				calls.push("markSidecar");

				return Promise.resolve();
			},
			markDiscoveredEmitted: () => {
				calls.push("markDiscovered");

				return Promise.resolve();
			},
			enqueueAnalysis: () => Promise.resolve({ id: "analysis-1" }),
			enqueueTrickplayGeneration: () => Promise.resolve({ id: "trickplay-1" }),
		};

		await expect(
			ingestMediaFileTask(
				{ libraryId: "library-1", libraryType: "movie", filePath: "/media/movie.mkv", fromFinding: true },
				{},
				dependencies,
				{
					operationId: "operation-1",
					taskId: "ingest-1",
					attempt: 2,
				},
			),
		).resolves.toMatchObject({ mediaFileId: "media-1", created: false, analysisTaskId: "analysis-1" });

		expect(calls).toEqual(["clearFinding", "sidecars", "markSidecar", "discovered", "markDiscovered"]);
	});
});

describe("media-file-ingest worker: completion order per episode target", () => {
	test("runs the completion sequence per additional episode target in order", async () => {
		const { calls, discovered, identified, dependencies } = createMultiEpisodeHarness();

		await expect(
			ingestMediaFileTask(
				{ libraryId: "library-1", libraryType: "tv_show", filePath: "/media/show.mkv", fromFinding: true },
				{},
				dependencies,
			),
		).resolves.toMatchObject({ mediaFileId: "media-metadata-1", created: true, analysisTaskId: "analysis-media-metadata-1" });

		expect(calls).toEqual([
			"persist:metadata-1",
			"clearFinding",
			"persist:metadata-2",
			"subtitles:media-metadata-2",
			"trickplay:media-metadata-2",
			"analysis:media-metadata-2",
			"sidecars:metadata-2",
			"discovered:media-metadata-2",
			"identified:media-metadata-2",
			"persist:metadata-3",
			"subtitles:media-metadata-3",
			"trickplay:media-metadata-3",
			"analysis:media-metadata-3",
			"sidecars:metadata-3",
			"discovered:media-metadata-3",
			"identified:media-metadata-3",
			"subtitles:media-metadata-1",
			"trickplay:media-metadata-1",
			"sidecars:metadata-1",
			"discovered:media-metadata-1",
			"identified:media-metadata-1",
			"analysis:media-metadata-1",
		]);

		// No correlation id in context — every emission falls back to its own row id.
		expect(discovered.map((event) => [event.mediaFileId, event.correlationId])).toEqual([
			["media-metadata-2", "media-metadata-2"],
			["media-metadata-3", "media-metadata-3"],
			["media-metadata-1", "media-metadata-1"],
		]);
		expect(identified.map((event) => [event.mediaFileId, event.metadataId, event.correlationId])).toEqual([
			["media-metadata-2", "metadata-2", "media-metadata-2"],
			["media-metadata-3", "metadata-3", "media-metadata-3"],
			["media-metadata-1", "metadata-1", "media-metadata-1"],
		]);
	});

	test("isolates a failed additional episode target and still completes the main row", async () => {
		const { calls, dependencies } = createMultiEpisodeHarness("metadata-3");

		await expect(
			ingestMediaFileTask(
				{ libraryId: "library-1", libraryType: "tv_show", filePath: "/media/show.mkv", fromFinding: true },
				{},
				dependencies,
			),
		).resolves.toMatchObject({ mediaFileId: "media-metadata-1", created: true, analysisTaskId: "analysis-media-metadata-1" });

		expect(calls).toEqual([
			"persist:metadata-1",
			"clearFinding",
			"persist:metadata-2",
			"subtitles:media-metadata-2",
			"trickplay:media-metadata-2",
			"analysis:media-metadata-2",
			"sidecars:metadata-2",
			"discovered:media-metadata-2",
			"identified:media-metadata-2",
			"persist:metadata-3",
			"subtitles:media-metadata-1",
			"trickplay:media-metadata-1",
			"sidecars:metadata-1",
			"discovered:media-metadata-1",
			"identified:media-metadata-1",
			"analysis:media-metadata-1",
		]);
	});
});

describe("media-file-ingest worker: retry repairs additional targets", () => {
	test("repairs post-create side effects for an existing additional target on retry", async () => {
		const calls: string[] = [];
		const dependencies: MediaFileIngestTaskDependencies = {
			findLibrary: () => Promise.resolve(createMockLibrary({ id: "library-1" })),
			processFile: () =>
				Promise.resolve(
					createMockProcessedFile({
						metadataId: "metadata-1",
						movieId: null,
						episodeId: "episode-1",
						additionalTargets: [{ metadataId: "metadata-2", movieId: null, episodeId: "episode-2" }],
					}),
				),
			upsertScanFinding: () => Promise.resolve(),
			deleteScanFinding: () => Promise.resolve(),
			createMediaFile: (data) => {
				calls.push(`persist:${data.metadataId}`);

				// Both rows already exist — a crashed attempt created them.
				return Promise.resolve({ mediaFile: { id: `media-${data.metadataId}` }, created: false });
			},
			findMediaByPaths: () => Promise.resolve([]),
			saveSidecars: (_library, mediaFiles) => {
				calls.push(`sidecars:${mediaFiles[0]?.metadataId}`);

				return Promise.resolve();
			},
			emitMediaDiscovered: (payload) => {
				calls.push(`discovered:${payload.mediaFileId}`);

				return Promise.resolve();
			},
			emitMediaIdentified: (payload) => {
				calls.push(`identified:${payload.mediaFileId}`);

				return Promise.resolve();
			},
			readIngestProgress: (mediaFileId) => {
				calls.push(`progress:${mediaFileId}`);

				// Production returns this shape for a row that never got marked.
				return Promise.resolve({ sidecarWritten: false, discoveredEmitted: false });
			},
			markSidecarWritten: (mediaFileId) => {
				calls.push(`markSidecar:${mediaFileId}`);

				return Promise.resolve();
			},
			markDiscoveredEmitted: (mediaFileId) => {
				calls.push(`markDiscovered:${mediaFileId}`);

				return Promise.resolve();
			},
			enqueueAnalysis: (data) => {
				calls.push(`analysis:${data.mediaFileId}`);

				return Promise.resolve({ id: `analysis-${data.mediaFileId}` });
			},
			enqueueTrickplayGeneration: () => Promise.resolve({ id: "trickplay-1" }),
		};

		await ingestMediaFileTask({ libraryId: "library-1", libraryType: "tv_show", filePath: "/media/show.mkv" }, {}, dependencies, {
			attempt: 2,
		});

		expect(calls).toEqual([
			"persist:metadata-1",
			"persist:metadata-2",
			// The additional target is repaired before the main row completes.
			"progress:media-metadata-2",
			"sidecars:metadata-2",
			"markSidecar:media-metadata-2",
			"discovered:media-metadata-2",
			"markDiscovered:media-metadata-2",
			"analysis:media-metadata-2",
			"progress:media-metadata-1",
			"sidecars:metadata-1",
			"markSidecar:media-metadata-1",
			"discovered:media-metadata-1",
			"markDiscovered:media-metadata-1",
			"analysis:media-metadata-1",
		]);
	});
});

describe("media-file-ingest worker: plugin event subscriber gate on fresh ingest", () => {
	test("builds no event payload when no plugin subscribes to either ingest event, but still marks discovered emitted", async () => {
		const harness = createGatedHarness({ hasSubscribers: () => false, created: true });
		let correlationReads = 0;
		const context = {
			get correlationId() {
				correlationReads += 1;

				return "corr-never-read";
			},
		};

		await expect(
			ingestMediaFileTask({ libraryId: "library-1", libraryType: "movie", filePath: "/media/movie.mkv" }, context, harness.dependencies, {
				operationId: "op-1",
			}),
		).resolves.toEqual({
			libraryId: "library-1",
			filePath: "/media/movie.mkv",
			mediaFileId: "media-1",
			created: true,
			analysisTaskId: "analysis-1",
		});

		expect(harness.queriedEvents).toEqual(["media.file.discovered", "media.file.identified"]);
		expect(harness.discovered).toEqual([]);
		expect(harness.identified).toEqual([]);
		expect(correlationReads).toBe(0);
		expect(harness.calls).toEqual(["persist", "sidecars", "markSidecar", "markDiscovered", "analysis"]);
	});

	test("emits only the subscribed ingest event with its literal payload when just one plugin subscribes", async () => {
		const harness = createGatedHarness({
			hasSubscribers: (event) => event === "media.file.identified",
			created: true,
		});

		await expect(
			ingestMediaFileTask(
				{ libraryId: "library-1", libraryType: "movie", filePath: "/media/movie.mkv" },
				{ correlationId: "corr-ctx" },
				harness.dependencies,
				{ operationId: "op-1" },
			),
		).resolves.toEqual({
			libraryId: "library-1",
			filePath: "/media/movie.mkv",
			mediaFileId: "media-1",
			created: true,
			analysisTaskId: "analysis-1",
		});

		expect(harness.queriedEvents).toEqual(["media.file.discovered", "media.file.identified"]);
		expect(harness.discovered).toEqual([]);
		expect(harness.identified).toEqual([
			{ mediaFileId: "media-1", metadataId: "metadata-1", status: "matched", correlationId: "corr-ctx" },
		]);
		expect(harness.calls).toEqual(["persist", "sidecars", "markSidecar", "markDiscovered", "identified", "analysis"]);
	});
});

describe("media-file-ingest worker: plugin event subscriber gate on retry ingest", () => {
	test("skips the retry discovered payload when no plugin subscribes but still records the discovered mark", async () => {
		const harness = createGatedHarness({
			hasSubscribers: () => false,
			created: false,
			progress: { sidecarWritten: false, discoveredEmitted: false },
		});
		let correlationReads = 0;
		const context = {
			get correlationId() {
				correlationReads += 1;

				return "corr-never-read";
			},
		};

		await expect(
			ingestMediaFileTask({ libraryId: "library-1", libraryType: "movie", filePath: "/media/movie.mkv" }, context, harness.dependencies, {
				attempt: 2,
			}),
		).resolves.toEqual({
			libraryId: "library-1",
			filePath: "/media/movie.mkv",
			mediaFileId: "media-1",
			created: false,
			analysisTaskId: "analysis-1",
		});

		expect(harness.queriedEvents).toEqual(["media.file.discovered"]);
		expect(harness.discovered).toEqual([]);
		expect(harness.identified).toEqual([]);
		expect(correlationReads).toBe(0);
		expect(harness.calls).toEqual(["persist", "progress", "sidecars", "markSidecar", "markDiscovered", "analysis"]);
	});
});
