import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { PluginCapabilityName, PluginHost, ReelVaultPlugin } from "@reelvault/sdk/plugin";

import { createPluginHost } from "@/plugins/lifecycle/host/plugin-host.factory";
import { PluginScope } from "@/plugins/lifecycle/host/plugin.scope";
import { isReelVaultPlugin } from "@/plugins/lifecycle/plugin-loader.utils";
import { pluginEventBus } from "@/system/extensions/plugin.events";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { PluginWorkerAdapter } from "./plugin-worker.adapter";
import { createRecordingLogger, type RecordedLogEntry, usePluginFixtureDirectories, writePluginPackage } from "./plugin-worker.fixture";

const PLUGIN_ID = "org.reelvault.worker-parity";
const CAPABILITIES: PluginCapabilityName[] = ["eventHandler", "mediaRead"];

const db = useTestDatabase();
const directories = usePluginFixtureDirectories();

/**
 * The parity harness: one fixture, loaded in both isolation modes against the
 * same real host, must produce the same observable result - log lines, values,
 * error codes and handler order.
 */
const FIXTURE = `export default {
	async setup(host) {
		host.logger.info("setup", { config: host.config, apiVersion: host.apiVersion, capabilities: host.capabilities });
		host.events.on("plugin.enabled", async (payload) => {
			host.logger.info("enabled", { pluginId: payload.pluginId });
			host.logger.info("media", { media: await host.media.get(host.config.mediaFileId) });
		});
		host.events.on("plugin.disabled", async () => {
			try {
				await host.metadata.get("meta-1");
			} catch (error) {
				host.logger.info("refused", { category: error.category, code: error.code });
			}
		});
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

async function runFixture(
	isolation: "in-process" | "worker",
	entryPath: string,
	config: Record<string, unknown>,
): Promise<RecordedLogEntry[]> {
	const { logger, entries } = createRecordingLogger();
	const scope = new PluginScope();
	scope.bindPluginId(PLUGIN_ID);
	scope.setDeclaredCapabilities(CAPABILITIES);
	const host = createPluginHost(PLUGIN_ID, logger, config, scope, { apiVersion: 1, capabilities: CAPABILITIES });
	let adapter: PluginWorkerAdapter | undefined;
	try {
		if (isolation === "worker") adapter = await setupInWorker(entryPath, host);
		else await setupInProcess(entryPath, host);

		// Sequential: the second event must observe the first one's handler completed.
		await pluginEventBus.emit("plugin.enabled", { pluginId: PLUGIN_ID });
		await pluginEventBus.emit("plugin.disabled", { pluginId: PLUGIN_ID });
		await waitFor(() => entries.some((entry) => entry.message === "refused"));

		return entries;
	} finally {
		adapter?.terminate();
		await scope.cleanup();
	}
}

describe("worker isolation parity", () => {
	test("both modes produce identical log lines, values, codes and handler order", async () => {
		const client = db.client();
		const mediaFileId = await insertMovieMediaFile(client, "/media/parity.mkv", "meta-parity");
		const directory = await directories.createDirectory();
		const pluginDirectory = await writePluginPackage(directory, { "index.mjs": FIXTURE });
		const entryPath = join(pluginDirectory, "index.mjs");
		const config = { mediaFileId, greeting: "hello" };

		const inProcess = await runFixture("in-process", entryPath, config);
		const worker = await runFixture("worker", entryPath, config);

		expect(worker).toEqual(inProcess);
		expect(inProcess.map((entry) => entry.message)).toEqual(["setup", "enabled", "media", "refused"]);
	});
});
