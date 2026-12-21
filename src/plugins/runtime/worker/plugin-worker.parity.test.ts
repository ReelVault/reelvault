import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type {
	MediaAnalysis,
	PluginCapabilityName,
	PluginHost,
	PluginMediaFile,
	ReelVaultPlugin,
	SeekCandidate,
	TrendingRankInput,
} from "@reelvault/sdk/plugin";

import { createPluginHost } from "@/plugins/lifecycle/host/plugin-host.factory";
import { PluginScope } from "@/plugins/lifecycle/host/plugin.scope";
import { isReelVaultPlugin } from "@/plugins/lifecycle/plugin-loader.utils";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";
import { pluginOperationBus } from "@/system/extensions/plugin.operations";

import { insertMovieMediaFile, insertSeriesEpisode } from "../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { PluginWorkerAdapter } from "./plugin-worker.adapter";
import { createRecordingLogger, type RecordedLogEntry, usePluginFixtureDirectories, writePluginPackage } from "./plugin-worker.fixture";

const PLUGIN_ID = "org.reelvault.worker-parity";
const CAPABILITIES: PluginCapabilityName[] = [
	"eventHandler",
	"mediaRead",
	"mediaAnalyzer",
	"metadataRead",
	"artifactsRead",
	"artifactsWrite",
	"storage",
	"markers",
	"httpFetch",
	"ffmpegRun",
	"discoveryHooks",
];

const db = useTestDatabase();
const directories = usePluginFixtureDirectories();

/**
 * The parity harness: one fixture, loaded in both isolation modes against the
 * same real host, must produce the same observable result - log lines, values,
 * error codes and handler order.
 *
 * Every bridged surface of slices 1 and 2 is exercised: the data capabilities
 * with real rows (media, metadata, artifacts, markers, storage), the ones whose
 * real inputs are environment-bound through their deterministic refusal (http,
 * ffmpeg), all hook registrations (three of them run), the operation chain
 * before/around/after with `next`, and one retained analyzer callback.
 */
const FIXTURE = `import { threadId } from "node:worker_threads";

function fail(host, label, run) {
	return run().then(
		(value) => host.logger.info(label, { value }),
		(error) => host.logger.info(label, { category: error.category, code: error.code }),
	);
}

function normalizeMarker(marker) {
	return { type: marker.type, startSeconds: marker.startSeconds, endSeconds: marker.endSeconds, label: marker.label, source: marker.source, pluginId: marker.pluginId };
}

export default {
	async setup(host) {
		// The first line proves which thread the plugin ran in; the harness compares the rest.
		host.logger.info("thread", { threadId });
		host.logger.info("identity", { apiVersion: host.apiVersion, capabilities: host.capabilities });

		const mediaFileId = host.config.mediaFileId;
		host.logger.info("media.get", { media: await host.media.get(mediaFileId) });
		host.logger.info("media.revision", { revision: await host.media.getRevision(mediaFileId) });
		host.logger.info("media.seasons", { seasons: [...(await host.media.listEpisodeFilesBySeason()).entries()] });
		host.logger.info("media.all", {
			files: (await host.media.listAllMediaFiles()).map((file) => [file.mediaFileId, file.mediaType, file.title ?? null]),
		});
		await host.media.registerAnalyzer({
			id: "parity-analyzer",
			name: "Parity analyzer",
			version: "1.0.0",
			analyze: ({ logger }) => {
				logger.info("analyzer.ran");
				return { source: "analyzed" };
			},
		});

		host.logger.info("metadata.get", { metadata: await host.metadata.get(host.config.metadataId) });
		host.logger.info("metadata.list", { titles: (await host.metadata.list()).map((item) => item.id) });
		host.logger.info("metadata.external", { found: await host.metadata.findByExternalId("tmdb", "1", "tv_show") });
		host.logger.info("metadata.externalMany", { found: await host.metadata.findManyByExternalIds("tmdb", ["1", "missing"], "tv_show") });

		for (const key of await host.storage.list()) await host.storage.delete(key);
		await host.storage.deleteBlob("parity-blob");
		await host.storage.set("alpha", { count: 1, nested: ["x"] });
		host.logger.info("storage.get", { value: await host.storage.get("alpha") });
		host.logger.info("storage.update", { value: await host.storage.update("alpha", (current) => ({ ...current, count: current.count + 1 })) });
		host.logger.info("storage.list", { keys: await host.storage.list() });
		const blob = await host.storage.putBlob("parity-blob", new TextEncoder().encode("blob-bytes"), { contentType: "text/plain", expiresInMs: 60000 });
		host.logger.info("storage.putBlob", { key: blob.key, contentType: blob.contentType, size: blob.size });
		const stored = await host.storage.getBlob("parity-blob");
		host.logger.info("storage.getBlob", { contentType: stored.contentType, text: await stored.content.text() });
		await host.storage.deleteBlob("parity-blob");
		host.logger.info("storage.missingBlob", { blob: await host.storage.getBlob("parity-blob") });
		await host.storage.delete("alpha");
		host.logger.info("storage.afterDelete", { value: await host.storage.get("alpha") });

		await host.markers.clear(mediaFileId);
		host.logger.info("markers.set", { markers: (await host.markers.set(mediaFileId, [{ type: "intro", startSeconds: 1, endSeconds: 5, label: "opening" }])).map(normalizeMarker) });
		host.logger.info("markers.list", { markers: (await host.markers.list(mediaFileId)).map(normalizeMarker) });
		await host.markers.clear(mediaFileId);
		host.logger.info("markers.clear", { markers: await host.markers.list(mediaFileId) });
		await fail(host, "markers.invalid", () => host.markers.set("missing-media", [{ type: "intro", startSeconds: 0, endSeconds: 1 }]));

		await host.artifacts.deleteByKind(mediaFileId, "preview");
		const artifact = await host.artifacts.write({ mediaFileId, kind: "preview", contentType: "image/webp", content: new Uint8Array([1, 2, 3]) });
		host.logger.info("artifacts.write", {
			artifact: { mediaFileId: artifact.mediaFileId, kind: artifact.kind, contentType: artifact.contentType, pluginId: artifact.pluginId },
		});
		host.logger.info("artifacts.list", { artifacts: (await host.artifacts.list(mediaFileId)).map((item) => [item.kind, item.contentType]) });
		host.logger.info("artifacts.delete", { removed: await host.artifacts.deleteByKind(mediaFileId, "preview") });

		// Real inputs for these are environment-bound: the host's deterministic refusal is the comparable result.
		await fail(host, "http.refused", () => host.http.fetch("http://127.0.0.1:1/never"));
		await fail(host, "ffmpeg.frame", () => host.ffmpeg.extractFrame({ mediaFileId, timeMs: 0 }));
		await fail(host, "ffmpeg.sprite", () => host.ffmpeg.extractSprite({ mediaFileId, timeMs: [0], width: 64, height: 64, columns: 1 }));
		await fail(host, "ffmpeg.analyse", () => host.ffmpeg.runAnalyse(["-i", "/etc/hosts", "-f", "null", "-"]));

		// Slice 2: every hook registers; beforeSeek runs two handlers in order and transforms the candidate twice.
		host.hooks.beforeArtifactCreate(({ candidate }) => host.logger.info("hook.artifact", { kind: candidate.kind }));
		host.hooks.beforeMediaRecognition(({ candidate }) => host.logger.info("hook.recognition", { title: candidate.title }));
		host.hooks.beforeMetadataSave(({ candidate }) => host.logger.info("hook.metadata", { title: candidate.title }));
		host.hooks.beforeUserRegister(({ candidate }) => host.logger.info("hook.registration", { email: candidate.email }));
		host.hooks.beforeUserLogin(({ candidate }) => host.logger.info("hook.login", { userId: candidate.userId }));
		host.hooks.beforeUserCreate(({ candidate }) => host.logger.info("hook.userCreate", { email: candidate.email }));
		host.hooks.beforeUserDelete(({ candidate }) => host.logger.info("hook.userDelete", { userId: candidate.userId }));
		host.hooks.beforeProfileCreate(({ candidate }) => host.logger.info("hook.profile", { name: candidate.name }));
		host.hooks.beforeStreamInit(({ candidate }) => host.logger.info("hook.stream", { mode: candidate.mode }));
		host.hooks.beforeSeek(({ candidate }) => {
			host.logger.info("hook.seek.first", { position: candidate.position });
			return { ...candidate, position: candidate.position + 1 };
		});
		host.hooks.beforeSeek(({ candidate }) => {
			host.logger.info("hook.seek.second", { position: candidate.position });
			return { ...candidate, position: candidate.position + 1 };
		});
		host.hooks.beforeDownloadQueue(() => undefined);
		host.hooks.beforeNotificationCreate(() => undefined);
		host.hooks.beforeLibraryCreate(() => undefined);
		host.hooks.beforeSettingsUpdate(({ candidate }) => host.logger.info("hook.settings", { keys: Object.keys(candidate.changes) }));

		host.operations.before("trending.rank", (input) => {
			host.logger.info("operation.before");
			return { items: input.items.map((item) => ({ ...item, score: item.score + 1 })) };
		});
		host.operations.around("trending.rank", async (input, next) => {
			host.logger.info("operation.around.enter", { scores: input.items.map((item) => item.score) });
			const output = await next();
			host.logger.info("operation.around.exit", { scores: output.items.map((item) => item.score) });
			return { items: output.items.toReversed() };
		});
		host.operations.after("trending.rank", (_input, output) => {
			host.logger.info("operation.after", { scores: output.items.map((item) => item.score) });
			return { items: output.items.map((item) => ({ ...item, score: item.score * 2 })) };
		});

		host.events.on("plugin.enabled", async (payload) => host.logger.info("event.enabled", { pluginId: payload.pluginId }));
	},
};
`;

/** Loads the fixture in this process, through the same stable package path the worker imports. */
async function setupInProcess(entryPath: string, host: PluginHost): Promise<void> {
	const module: unknown = await import(pathToFileURL(entryPath).href);
	const plugin: unknown = (module as { default?: unknown }).default;
	if (!isReelVaultPlugin(plugin)) throw new Error("The parity fixture does not export a ReelVault plugin");
	const loaded: ReelVaultPlugin = plugin;
	await loaded.setup(host);
}

/** Loads the same fixture in a Worker and drives it over the bridge. */
async function setupInWorker(entryPath: string, host: PluginHost): Promise<PluginWorkerAdapter> {
	const adapter = new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath });
	await adapter.load();
	await adapter.setup(host);

	return adapter;
}

interface FixtureOutcome {
	/** The thread line (main thread 0, worker > 0); excluded from the parity comparison. */
	thread: RecordedLogEntry | undefined;
	entries: RecordedLogEntry[];
	seek: SeekCandidate;
	operation: TrendingRankInput;
	executeCount: number;
	analysis: MediaAnalysis | undefined;
	analyzerIdentity: { id: string; name: string; version: string } | undefined;
}

async function runFixture(isolation: "in-process" | "worker", entryPath: string, config: Record<string, unknown>): Promise<FixtureOutcome> {
	const { logger, entries } = createRecordingLogger();
	const scope = new PluginScope();
	scope.bindPluginId(PLUGIN_ID);
	scope.setDeclaredCapabilities(CAPABILITIES);
	const host = createPluginHost(PLUGIN_ID, logger, config, scope, { apiVersion: 1, capabilities: CAPABILITIES });
	let adapter: PluginWorkerAdapter | undefined;
	try {
		if (isolation === "worker") adapter = await setupInWorker(entryPath, host);
		else await setupInProcess(entryPath, host);

		await pluginEventBus.emit("plugin.enabled", { pluginId: PLUGIN_ID });
		const seek = await pluginHookBus.run("beforeSeek", { sessionId: "session-1", position: 30 });
		let executeCount = 0;
		const operation = await pluginOperationBus.run("trending.rank", { items: [{ metadataId: "m1", score: 1 }] }, async (input) => {
			executeCount += 1;

			return input;
		});
		const analyzer = scope.getAnalyzers()[0];
		let analysis: MediaAnalysis | undefined;
		if (analyzer) analysis = await analyzer.analyze({ media: { fileName: "parity.mkv" } as unknown as PluginMediaFile, logger });
		const analyzerIdentity = analyzer ? { id: analyzer.id, name: analyzer.name, version: analyzer.version } : undefined;
		const [thread, ...rest] = entries;

		return { thread, entries: rest, seek, operation, executeCount, analysis, analyzerIdentity };
	} finally {
		// The production unload order: the scope (and an analyzer's dispose) before the worker dies.
		await scope.cleanup();
		adapter?.terminate();
	}
}

describe("worker isolation parity", () => {
	test("both modes produce identical values, codes, handler order and log lines", async () => {
		const client = db.client();
		const mediaFileId = await insertMovieMediaFile(client, "/media/parity.mkv", "meta-parity");
		await insertSeriesEpisode(client, null);
		const directory = await directories.createDirectory();
		const pluginDirectory = await writePluginPackage(directory, { "index.mjs": FIXTURE });
		const entryPath = join(pluginDirectory, "index.mjs");
		const config = { mediaFileId, metadataId: "show-1" };

		const inProcess = await runFixture("in-process", entryPath, config);
		const worker = await runFixture("worker", entryPath, config);

		// Isolation really happened: the fixture ran on the main thread in one mode and inside a Worker in the other.
		expect(inProcess.thread?.meta?.threadId).toBe(0);
		expect(worker.thread?.meta?.threadId).toBeGreaterThan(0);
		expect(worker.entries).toEqual(inProcess.entries);
		expect(worker.seek).toEqual(inProcess.seek);
		expect(worker.operation).toEqual(inProcess.operation);
		expect(worker.executeCount).toBe(inProcess.executeCount);
		expect(worker.analysis).toEqual(inProcess.analysis);
		expect(worker.analyzerIdentity).toEqual(inProcess.analyzerIdentity);

		// The chain ran in order, once, and the hook transformed what the next handler saw.
		expect(inProcess.seek.position).toBe(32);
		expect(inProcess.executeCount).toBe(1);
		expect(inProcess.operation).toEqual({ items: [{ metadataId: "m1", score: 4 }] });
		expect(inProcess.analysis).toEqual({ source: "analyzed" });
		const meta = (message: string): Record<string, unknown> | undefined =>
			inProcess.entries.find((entry) => entry.message === message)?.meta;
		expect(meta("markers.invalid")).toEqual({ category: "not_found", code: "media_file.not_found" });
		expect(meta("http.refused")).toEqual({ category: "forbidden", code: "plugin.http.private_address" });
		expect(meta("ffmpeg.frame")).toEqual({ category: "not_found", code: "plugin.ffmpeg.media_not_found" });
		expect(meta("ffmpeg.sprite")).toEqual({ category: "not_found", code: "plugin.ffmpeg.media_not_found" });
		expect(meta("ffmpeg.analyse")).toEqual({ category: "validation", code: "plugin.ffmpeg.security_violation" });
		expect(inProcess.entries.map((entry) => entry.message)).toEqual([
			"identity",
			"media.get",
			"media.revision",
			"media.seasons",
			"media.all",
			"metadata.get",
			"metadata.list",
			"metadata.external",
			"metadata.externalMany",
			"storage.get",
			"storage.update",
			"storage.list",
			"storage.putBlob",
			"storage.getBlob",
			"storage.missingBlob",
			"storage.afterDelete",
			"markers.set",
			"markers.list",
			"markers.clear",
			"markers.invalid",
			"artifacts.write",
			"artifacts.list",
			"artifacts.delete",
			"http.refused",
			"ffmpeg.frame",
			"ffmpeg.sprite",
			"ffmpeg.analyse",
			"event.enabled",
			"hook.seek.first",
			"hook.seek.second",
			"operation.before",
			"operation.around.enter",
			"operation.around.exit",
			"operation.after",
			"analyzer.ran",
		]);
	});
});
