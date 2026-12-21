import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { PluginCapabilityName, PluginHost } from "@reelvault/sdk/plugin";
import { fmtMs, metric, printTable, summarizeLatencies, task, type TaskMetrics } from "benchkit";

import { createPluginHost } from "@/plugins/lifecycle/host/plugin-host.factory";
import { PluginScope } from "@/plugins/lifecycle/host/plugin.scope";
import { materializePluginRuntime, pluginRuntimeRoot, removePluginRuntime } from "@/plugins/lifecycle/plugin-runtime.service";
import { PluginWorkerAdapter } from "@/plugins/runtime/worker/plugin-worker.adapter";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";

/**
 * Worker-per-plugin runtime (MEM M1-1). Measures the two claims the runtime
 * rests on:
 *  - restarting a worker does not retain the plugin's module graph, while the
 *    in-process UUID mirror does (Bun's ESM cache never unloads);
 *  - one bridged callback costs microseconds, not milliseconds.
 * Memory is sampled after a forced GC; each arm is its own task, so read the
 * windows within one arm (heapUsed is process-wide and accumulates across arms).
 */

export const meta = {
	description: "Worker-per-plugin runtime: restart memory plateau vs the in-process mirror, and bridged callback latency",
};

const PLUGIN_ID = "org.reelvault.bench-worker";
const RESTARTS = 120;
/** The window a slope is fitted over; the first window is warm-up. */
const WINDOW = 20;
const CALLBACK_ROUNDS = 500;

/** A module-size payload: a retained module graph keeps it, a terminated isolate drops it. */
const FIXTURE = `const payload = Array.from({ length: 8000 }, (_, index) => ({ index, text: "reelvault-plugin-payload-" + index }));
export default {
	async setup(host) {
		host.logger.info("loaded", { entries: payload.length });
	},
};
`;

/** One event handler: the round trip the bridge adds is the measurement. */
const EVENT_FIXTURE = `export default {
	async setup(host) {
		host.events.on("plugin.enabled", () => {
			// The round trip is the measurement.
		});
	},
};
`;

const BENCH_LOGGER = createLogger("PluginWorkerBench", { level: "fatal" });

function createHost(capabilities: PluginCapabilityName[] = []): { host: PluginHost; scope: PluginScope } {
	const scope = new PluginScope();
	scope.bindPluginId(PLUGIN_ID);
	scope.setDeclaredCapabilities(capabilities);

	return { host: createPluginHost(PLUGIN_ID, BENCH_LOGGER, {}, scope, { apiVersion: 1, capabilities }), scope };
}

function sampleHeap(): number {
	Bun.gc(true);
	Bun.gc(true);

	return process.memoryUsage().heapUsed;
}

function slope(values: number[]): number {
	const n = values.length;
	const meanX = (n - 1) / 2;
	const meanY = values.reduce((sum, value) => sum + value, 0) / n;
	let numerator = 0;
	let denominator = 0;
	for (let index = 0; index < n; index++) {
		numerator += (index - meanX) * ((values[index] ?? 0) - meanY);
		denominator += (index - meanX) ** 2;
	}

	return numerator / denominator;
}

/** Per-window slopes in KiB: a decaying sequence is warm-up, a constant one is retention. */
function windowSlopes(samples: number[]): string[] {
	const slopes: string[] = [];
	for (let start = 0; start + WINDOW <= samples.length; start += WINDOW) {
		slopes.push((slope(samples.slice(start, start + WINDOW)) / 1024).toFixed(2));
	}

	return slopes;
}

function printWindowSlopes(title: string, slopes: string[]): void {
	printTable(
		title,
		["window", "slope KiB"],
		slopes.map((value, index) => [String(index + 1), value]),
	);
}

async function createFixture(source: string): Promise<{ directory: string; pluginDirectory: string; entryPath: string }> {
	const directory = await mkdtemp(join(tmpdir(), "rv-worker-bench-"));
	const pluginDirectory = join(directory, "plugin");
	await mkdir(pluginDirectory, { recursive: true });
	await writeFile(join(pluginDirectory, "index.mjs"), source);

	return { directory, pluginDirectory, entryPath: join(pluginDirectory, "index.mjs") };
}

/** Settles a terminated worker so the next sample sees its reclaimed isolate. */
async function settle(): Promise<void> {
	await new Promise((resolve) => {
		setTimeout(resolve, 20);
	});
}

task("plugin worker: restart memory plateau", async () => {
	const { directory, entryPath } = await createFixture(FIXTURE);
	const { host, scope } = createHost();
	const samples: number[] = [];
	try {
		for (let restart = 0; restart < RESTARTS; restart++) {
			const adapter = new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath });
			// awaits: sequential - the worker loads before it is torn down again
			await adapter.load();
			await adapter.setup(host);
			adapter.terminate();
			await settle();
			samples.push(sampleHeap());
		}
	} finally {
		await scope.cleanup();
		await removeTree(directory);
	}

	const metrics: TaskMetrics = { "heap slope KiB/restart": metric(slope(samples) / 1024, false) };
	printWindowSlopes(
		`Worker restarts (${RESTARTS}, KiB per ${WINDOW}-restart window; a plateau decays to ~0)`,
		windowSlopes(samples).slice(1),
	);

	return { ok: true, data: { metrics } };
});

task("plugin runtime mirror: reload memory", async () => {
	const { directory, pluginDirectory } = await createFixture(FIXTURE);
	const runtimeRoot = pluginRuntimeRoot(directory);
	const samples: number[] = [];
	try {
		for (let reload = 0; reload < RESTARTS; reload++) {
			const runtimeDirectory = await materializePluginRuntime(pluginDirectory, runtimeRoot);
			try {
				await import(pathToFileURL(join(runtimeDirectory, "index.mjs")).href);
			} finally {
				await removePluginRuntime(runtimeDirectory);
			}
			samples.push(sampleHeap());
		}
	} finally {
		await removeTree(directory);
	}

	const metrics: TaskMetrics = { "heap slope KiB/reload": metric(slope(samples) / 1024, false) };
	printWindowSlopes(
		`In-process mirror reloads (${RESTARTS}, KiB per ${WINDOW}-reload window; retention stays constant)`,
		windowSlopes(samples).slice(1),
	);

	return { ok: true, data: { metrics } };
});

task("plugin worker: bridged callback latency", async () => {
	const { directory, entryPath } = await createFixture(EVENT_FIXTURE);

	// In-process baseline first, with exactly one handler on the bus.
	const unsubscribe = pluginEventBus.on(PLUGIN_ID, "plugin.enabled", () => {
		// The round trip is the measurement; the handler has no work of its own.
	});
	const inProcessSamples: number[] = [];
	try {
		for (let round = 0; round < CALLBACK_ROUNDS; round++) {
			const started = performance.now();
			await pluginEventBus.emit("plugin.enabled", { pluginId: PLUGIN_ID });
			inProcessSamples.push(performance.now() - started);
		}
	} finally {
		unsubscribe();
	}

	const { host, scope } = createHost(["eventHandler"]);
	const adapter = new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath });
	try {
		await adapter.load();
		await adapter.setup(host);
		const workerSamples: number[] = [];
		for (let round = 0; round < CALLBACK_ROUNDS; round++) {
			const started = performance.now();
			await pluginEventBus.emit("plugin.enabled", { pluginId: PLUGIN_ID });
			workerSamples.push(performance.now() - started);
		}

		const worker = summarizeLatencies(workerSamples);
		const inProcess = summarizeLatencies(inProcessSamples);
		printTable(
			"Event handler round trip (worker vs in-process dispatch)",
			["arm", "calls", "p50", "p95", "max"],
			[
				["worker", String(worker.count), fmtMs(worker.p50Ms), fmtMs(worker.p95Ms), fmtMs(worker.maxMs)],
				["in-process", String(inProcess.count), fmtMs(inProcess.p50Ms), fmtMs(inProcess.p95Ms), fmtMs(inProcess.maxMs)],
			],
		);
		const metrics: TaskMetrics = {
			"callback p50 us": metric(worker.p50Ms * 1000, false),
			"callback p95 us": metric(worker.p95Ms * 1000, false),
		};

		return { ok: true, data: { metrics } };
	} finally {
		adapter.terminate();
		await scope.cleanup();
		await removeTree(directory);
	}
});
