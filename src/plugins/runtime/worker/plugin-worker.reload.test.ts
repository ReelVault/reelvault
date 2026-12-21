import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { PluginHost } from "@reelvault/sdk/plugin";

import { PluginWorkerAdapter } from "./plugin-worker.adapter";
import { createRecordingLogger, usePluginFixtureDirectories, writePluginPackage } from "./plugin-worker.fixture";

const PLUGIN_ID = "org.reelvault.worker-reload";
const directories = usePluginFixtureDirectories();

/** Enough restarts that one retained module graph per cycle would be unmistakable (the design's proof: 50). */
const CYCLES = 50;
/** The last N samples the growth is measured over (the design's proof: < 2 MiB over the last 20). */
const WINDOW = 20;
/** A worker-hosted reload must plateau: each restart starts from the same memory. */
const MAX_PLATEAU_GROWTH_BYTES = 2 * 1024 * 1024;

/** A module-size payload: a retained module graph keeps it, a terminated isolate drops it. */
const FIXTURE = `const payload = Array.from({ length: 8000 }, (_, index) => ({ index, text: "reelvault-plugin-payload-" + index }));
export default {
	async setup(host) {
		host.logger.info("loaded", { entries: payload.length });
		host.events.on("plugin.enabled", () => undefined);
		host.hooks.beforeSeek(() => undefined);
		host.hooks.beforeMetadataSave(() => undefined);
		host.operations.before("trending.rank", () => undefined);
		host.operations.around("trending.rank", async (input, next) => {
			await next();
			return input;
		});
		host.logger.info("media", { media: await host.media.get("missing") });
		host.logger.info("stored", { value: await host.storage.update("counter", (value) => (typeof value === "number" ? value + 1 : 1)) });
	},
};
`;

/**
 * One memory sample after a forced GC. Only `heapUsed` is asserted: RSS is
 * printed as a diagnostic, not pinned - the OS returns a terminated worker's
 * pages lazily, so an RSS bound would measure the allocator, not the bridge.
 */
interface Sample {
	heapUsed: number;
	rss: number;
}

function sampleMemory(): Sample {
	Bun.gc(true);
	Bun.gc(true);
	const usage = process.memoryUsage();

	return { heapUsed: usage.heapUsed, rss: usage.rss };
}

/** Lets a terminated worker release its isolate before the sample is taken. */
async function settle(): Promise<void> {
	await new Promise((resolve) => {
		setTimeout(resolve, 10);
	});
}

describe("plugin worker reload memory", () => {
	test("each restart reclaims its plugin memory: the main heap plateaus across reloads", async () => {
		const directory = await directories.createDirectory();
		const pluginDirectory = await writePluginPackage(directory, { "index.mjs": FIXTURE });
		const entryPath = join(pluginDirectory, "index.mjs");
		const { logger, entries } = createRecordingLogger();
		let around: ((input: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined;
		const host = {
			apiVersion: 1,
			capabilities: [],
			config: {},
			logger,
			events: { on: () => undefined },
			hooks: { beforeSeek: () => undefined, beforeMetadataSave: () => undefined },
			operations: {
				before: () => undefined,
				around: (_id: string, handler: typeof around) => {
					around = handler;
				},
			},
			media: { get: async () => null },
			storage: { update: async (_key: string, updater: (value: unknown) => unknown) => await updater(1) },
		} as unknown as PluginHost;

		const samples: Sample[] = [];
		for (let cycle = 0; cycle < CYCLES; cycle++) {
			const adapter = new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath });
			// awaits: sequential - the worker loads before it is torn down again
			await adapter.load();
			await adapter.setup(host);
			// One full around round trip per cycle: the callback and its main-thread `next` both cross.
			if (!around) throw new Error("The fixture did not register its around handler");
			await around({}, async () => ({}));
			adapter.terminate();
			await settle();
			samples.push(sampleMemory());
		}

		// Every cycle really ran the plugin in a worker: a plateau without this
		// check would also pass when nothing was ever loaded.
		expect(entries.filter((entry) => entry.message === "loaded")).toHaveLength(CYCLES);
		expect(entries[0]).toEqual({ level: "info", message: "loaded", meta: { entries: 8000 } });
		expect(entries.filter((entry) => entry.message === "media")).toHaveLength(CYCLES);
		expect(entries.filter((entry) => entry.message === "stored")).toHaveLength(CYCLES);

		const window = samples.slice(-WINDOW);
		const growth = (window.at(-1)?.heapUsed ?? 0) - (window[0]?.heapUsed ?? 0);
		console.log(`[reload] worker heap growth ${(growth / 1024 / 1024).toFixed(2)} MiB over ${WINDOW} restarts`);
		expect(growth).toBeLessThan(MAX_PLATEAU_GROWTH_BYTES);
	}, 60_000);
});
