import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import type { Logger } from "@reelvault/sdk/common/logger";
import type { PluginHost } from "@reelvault/sdk/plugin";

import { createLogger, currentLogLevel, setLogLevel } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

import { PluginWorkerAdapter } from "./plugin-worker.adapter";
import { createRecordingLogger, usePluginFixtureDirectories, writePluginPackage } from "./plugin-worker.fixture";

const PLUGIN_ID = "org.reelvault.worker-logging";
const directories = usePluginFixtureDirectories();
const adapters: PluginWorkerAdapter[] = [];
const initialLevel = currentLogLevel();

afterEach(() => {
	for (const adapter of adapters.splice(0)) adapter.terminate();
});
afterAll(() => {
	setLogLevel(initialLevel);
});

/** The real logger as the host logger: it is the one with a level check the worker can mirror. */
function hostWith(logger: Logger): PluginHost {
	return { apiVersion: 1, capabilities: [], config: {}, logger, events: { on: () => undefined } } as unknown as PluginHost;
}

async function startWorker(source: string, host: PluginHost): Promise<PluginWorkerAdapter> {
	const directory = await directories.createDirectory();
	const pluginDirectory = await writePluginPackage(directory, { "index.mjs": source });
	const adapter = new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath: join(pluginDirectory, "index.mjs") });
	adapters.push(adapter);
	await adapter.load();
	await adapter.setup(host);

	return adapter;
}

/** Records the messages the adapter receives from its worker; the handler is where they all pass. */
function countReceivedMessages(): { received: unknown[]; restore: () => void } {
	const received: unknown[] = [];
	// The handler is private to the class but a plain prototype method at runtime.
	const prototype = PluginWorkerAdapter.prototype as unknown as { handleMessage: (message: unknown) => void };
	const original = prototype.handleMessage;
	const handleMessage = spyOn(prototype, "handleMessage");
	handleMessage.mockImplementation(function patched(this: unknown, message: unknown) {
		received.push(message);

		return original.call(this, message);
	});

	return { received, restore: () => handleMessage.mockRestore() };
}

/** Every log entry that crossed the bridge, read from the messages themselves (before any host logger drops it). */
function receivedLogEntries(received: unknown[]): Array<Record<string, unknown>> {
	const entries: Array<Record<string, unknown>> = [];
	for (const message of received) {
		if (!isRecord(message) || message.type !== "log" || !Array.isArray(message.entries)) continue;
		for (const entry of message.entries) {
			if (isRecord(entry)) entries.push(entry);
		}
	}

	return entries;
}

test("drops a disabled level in the worker instead of crossing the bridge", async () => {
	setLogLevel("info");
	const { received, restore } = countReceivedMessages();
	try {
		await startWorker(
			`export default {
				async setup(host) {
					for (let index = 0; index < 1000; index++) host.logger.debug("hidden " + index);
					host.logger.info("visible");
				},
			};`,
			hostWith(createLogger("WorkerLoggingGate")),
		);

		expect(receivedLogEntries(received)).toEqual([{ level: "info", message: "visible" }]);
	} finally {
		restore();
	}
});

test("mirrors a runtime level change in a running worker", async () => {
	setLogLevel("info");
	const { received, restore } = countReceivedMessages();
	try {
		const adapter = await startWorker(
			`export default {
				async setup(host) {
					host.events.on("plugin.enabled", () => host.logger.debug("later"));
				},
			};`,
			hostWith(createLogger("WorkerLoggingLevel")),
		);

		setLogLevel("debug");
		// The handler registered during setup is worker callback id 1.
		await adapter.invokeCallback(1, []);

		expect(receivedLogEntries(received)).toEqual([{ level: "debug", message: "later" }]);
	} finally {
		restore();
	}
});

test("drops only the log line that cannot cross the worker boundary", async () => {
	const { logger, entries } = createRecordingLogger();

	await startWorker(
		`export default {
			async setup(host) {
				host.logger.info("bad", { callback: () => undefined });
				host.logger.info("good", { value: 1 });
			},
		};`,
		hostWith(logger),
	);

	expect(entries.map((entry) => entry.message)).toEqual(["good", "Dropped 1 plugin log line(s) that could not cross the worker boundary"]);
	expect(entries[0]?.meta).toEqual({ value: 1 });
});

test("carries a child logger's context into every entry it writes", async () => {
	const { logger, entries } = createRecordingLogger();

	await startWorker(
		`export default {
			async setup(host) {
				const child = host.logger.child({ handler: "child" });
				child.info("with meta", { extra: 1 });
				child.info("without meta");
			},
		};`,
		hostWith(logger),
	);

	expect(entries).toEqual([
		{ level: "info", message: "with meta", meta: { handler: "child", extra: 1 } },
		{ level: "info", message: "without meta", meta: { handler: "child" } },
	]);
});

test("sends a burst of log lines as a few batched messages, in order", async () => {
	const { logger } = createRecordingLogger();
	const { received, restore } = countReceivedMessages();
	try {
		await startWorker(
			`export default {
				async setup(host) {
					for (let index = 0; index < 250; index++) host.logger.info("line " + index);
					host.logger.error("failed", new Error("boom"));
				},
			};`,
			hostWith(logger),
		);

		const logMessages = received.filter((message) => isRecord(message) && message.type === "log");
		// 251 lines at 100 per message: 100, 100, then the rest flushed before setup-complete.
		expect(logMessages).toHaveLength(3);
		const entries = receivedLogEntries(received);
		expect(entries.map((entry) => entry.message)).toEqual([...Array.from({ length: 250 }, (_, index) => `line ${index}`), "failed"]);
		expect(entries.at(-1)).toMatchObject({ level: "error", error: { name: "Error", message: "boom" } });
	} finally {
		restore();
	}
});
