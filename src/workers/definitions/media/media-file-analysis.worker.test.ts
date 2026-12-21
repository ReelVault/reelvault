import { afterEach, describe, expect, test } from "bun:test";

import type { PluginMediaFile } from "@reelvault/sdk/common";
import type { MediaAnalyzer, PluginManifest, PluginRuntime } from "@reelvault/sdk/plugin";
import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginMediaService } from "@/plugins/capabilities/plugin.media";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { pluginEventBus } from "@/system/extensions/plugin.events";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { analyzeMediaFileTask } from "./media-file-analysis.worker";

// The media row and the analysis write are real: the task reads the file through the real
// service and the test reads the stored tag back. The plugin's answer and the event bus are
// the boundaries, so the test supplies them. Whether analyzers are registered is stubbed
// where the registry's own emptiness is the fanout test's subject; one case registers a
// real analyzer instead and clears the registry afterwards.
const db = useTestDatabase();
const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	pluginRegistry.clear();
});

async function qualityTagOf(mediaFileId: string): Promise<string | null | undefined> {
	const [row] = await db
		.client()
		.select({ qualityTag: schema.mediaFiles.qualityTag })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, mediaFileId));

	return row?.qualityTag;
}

function stubReadyCapture(emitted: unknown[]): MethodStub {
	return stubMethod(pluginEventBus, "publish", (event: string, input: unknown) => {
		emitted.push({ event, input });
	});
}

function registerTestAnalyzer(analyze: MediaAnalyzer["analyze"]): void {
	const manifest: PluginManifest = {
		id: "analysis-test-plugin",
		name: "Analysis test plugin",
		version: "1.0.0",
		entry: "./dist/index.js",
		capabilities: ["mediaAnalyzer"],
	};
	const runtime: PluginRuntime = {
		manifest,
		plugin: { setup: async () => undefined },
		state: "discovered",
		providerIds: [],
		subtitleProviderIds: [],
		analyzerIds: ["test-analyzer"],
		jobNames: [],
	};
	pluginRegistry.register(runtime, [], [{ id: "test-analyzer", name: "Test analyzer", version: "1.0.0", analyze }]);
}

describe("media-file-analysis worker", () => {
	test("persists the plugin analysis on the media file, then emits media ready", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/movies/movie.mkv", "metadata-1");
		const analyzed: PluginMediaFile[] = [];
		const emitted: unknown[] = [];
		let tagAtEmit: string | null | undefined;
		let publishSettled: Promise<void> | undefined;
		stubs.push(
			stubMethod(pluginRegistry, "hasAnalyzers", () => true),
			stubMethod(pluginRegistry, "analyzeMedia", (media: PluginMediaFile) => {
				analyzed.push(media);

				return Promise.resolve({ qualityTag: "1080p" });
			}),
			stubMethod(pluginEventBus, "publish", (event: string, input: unknown) => {
				emitted.push({ event, input });
				publishSettled = (async () => {
					tagAtEmit = await qualityTagOf(mediaFileId);
				})();
			}),
		);

		await expect(analyzeMediaFileTask({ libraryId: "library-1", mediaFileId, metadataId: "metadata-1" })).resolves.toEqual({
			mediaFileId,
			analyzed: true,
		});
		await publishSettled;

		expect(analyzed).toMatchObject([{ id: mediaFileId, metadataId: "metadata-1", fileName: "movie.mkv" }]);
		// The listeners of media.file.ready already see the analysis the task stored.
		expect(tagAtEmit).toBe("1080p");
		expect(emitted).toEqual([
			{
				event: "media.file.ready",
				input: { libraryId: "library-1", mediaFileId, metadataId: "metadata-1", correlationId: mediaFileId },
			},
		]);
	});

	test("emits media ready and leaves the row untouched when no plugin answers the analysis", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/movies/movie.mkv", "metadata-1");
		let emittedEvent = "";
		stubs.push(
			stubMethod(pluginRegistry, "hasAnalyzers", () => true),
			stubMethod(pluginRegistry, "analyzeMedia", () => Promise.resolve({})),
			stubMethod(pluginEventBus, "publish", (event: string) => {
				emittedEvent = event;
			}),
		);

		await expect(analyzeMediaFileTask({ libraryId: "library-1", mediaFileId, metadataId: "metadata-1" })).resolves.toEqual({
			mediaFileId,
			analyzed: false,
		});

		expect(await qualityTagOf(mediaFileId)).toBeNull();
		expect(emittedEvent).toBe("media.file.ready");
	});

	test("does not read the media file when no analyzer is registered", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/movies/movie.mkv", "metadata-1");
		const emitted: unknown[] = [];
		stubs.push(
			stubMethod(pluginRegistry, "hasAnalyzers", () => false),
			// A read attempt fails the task, so resolving below proves the row was never read.
			stubMethod(pluginMediaService, "get", () => {
				throw new Error("media read must be skipped");
			}),
			stubReadyCapture(emitted),
		);

		await expect(analyzeMediaFileTask({ libraryId: "library-1", mediaFileId, metadataId: "metadata-1" })).resolves.toEqual({
			mediaFileId,
			analyzed: false,
		});

		expect(await qualityTagOf(mediaFileId)).toBeNull();
		expect(emitted).toEqual([
			{
				event: "media.file.ready",
				input: { libraryId: "library-1", mediaFileId, metadataId: "metadata-1", correlationId: mediaFileId },
			},
		]);
	});
});

describe("media-file-analysis worker with registered analyzers", () => {
	test("runs a registered analyzer against the stored media file and stores its analysis", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/movies/movie.mkv", "metadata-1");
		const seen: PluginMediaFile[] = [];
		const emitted: unknown[] = [];
		registerTestAnalyzer(({ media }) => {
			seen.push(media);

			return { qualityTag: "720p" };
		});
		stubs.push(stubReadyCapture(emitted));

		await expect(analyzeMediaFileTask({ libraryId: "library-1", mediaFileId, metadataId: "metadata-1" })).resolves.toEqual({
			mediaFileId,
			analyzed: true,
		});

		expect(seen[0]?.id).toBe(mediaFileId);
		expect(seen[0]?.metadataId).toBe("metadata-1");
		expect(seen[0]?.fileName).toBe("movie.mkv");
		expect(await qualityTagOf(mediaFileId)).toBe("720p");
		expect(emitted).toEqual([
			{
				event: "media.file.ready",
				input: { libraryId: "library-1", mediaFileId, metadataId: "metadata-1", correlationId: mediaFileId },
			},
		]);
	});

	test("emits media ready without analyzing when the media file is gone", async () => {
		const emitted: unknown[] = [];
		stubs.push(
			stubMethod(pluginRegistry, "hasAnalyzers", () => true),
			// Analyzing a missing file would fail the task, so resolving below proves it never ran.
			stubMethod(pluginRegistry, "analyzeMedia", () => {
				throw new Error("analysis must not run without a media file");
			}),
			stubReadyCapture(emitted),
		);

		await expect(analyzeMediaFileTask({ libraryId: "library-1", mediaFileId: "mf-missing", metadataId: "metadata-1" })).resolves.toEqual({
			mediaFileId: "mf-missing",
			analyzed: false,
		});

		expect(emitted).toEqual([
			{
				event: "media.file.ready",
				input: { libraryId: "library-1", mediaFileId: "mf-missing", metadataId: "metadata-1", correlationId: "mf-missing" },
			},
		]);
	});
});
