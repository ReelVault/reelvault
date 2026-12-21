import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { Logger } from "@reelvault/sdk/common/logger";
import { type PluginCapabilityName, PluginHookRejection, type PluginHost } from "@reelvault/sdk/plugin";

import { createPluginHost } from "@/plugins/lifecycle/host/plugin-host.factory";
import { runWithPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { PluginScope } from "@/plugins/lifecycle/host/plugin.scope";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { DomainError } from "@/utils/errors/domain.errors";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { PluginWorkerAdapter } from "./plugin-worker.adapter";
import { createRecordingLogger, type RecordedLogEntry, usePluginFixtureDirectories, writePluginPackage } from "./plugin-worker.fixture";

const PLUGIN_ID = "org.reelvault.worker-bridge";
const DOMAIN_ERRORS_MODULE = join(import.meta.dir, "../../../utils/errors/domain.errors.ts");
const SDK_HOOKS_MODULE = join(import.meta.dir, "../../../../node_modules/@reelvault/sdk/dist/plugin/hooks.mjs");

useTestDatabase();
const directories = usePluginFixtureDirectories();

const adapters: PluginWorkerAdapter[] = [];
const scopes: PluginScope[] = [];

afterEach(async () => {
	for (const adapter of adapters.splice(0)) adapter.terminate();
	for (const scope of scopes.splice(0)) await scope.cleanup();
});

function trackAdapter(adapter: PluginWorkerAdapter): PluginWorkerAdapter {
	adapters.push(adapter);

	return adapter;
}

async function createHost(
	capabilities: PluginCapabilityName[],
	logger: Logger,
	config: Record<string, unknown> = {},
): Promise<{ scope: PluginScope; host: PluginHost }> {
	const scope = new PluginScope();
	scopes.push(scope);
	scope.bindPluginId(PLUGIN_ID);
	scope.setDeclaredCapabilities(capabilities);
	const host = createPluginHost(PLUGIN_ID, logger, config, scope, { apiVersion: 1, capabilities });

	return { scope, host };
}

/** Writes one fixture package and returns the adapter plus the recording logger the host writes through. */
async function startWorker(
	source: string,
	capabilities: PluginCapabilityName[],
	config: Record<string, unknown> = {},
): Promise<{ adapter: PluginWorkerAdapter; host: PluginHost; entries: RecordedLogEntry[] }> {
	const directory = await directories.createDirectory();
	const pluginDirectory = await writePluginPackage(directory, { "index.mjs": source });
	const { logger, entries } = createRecordingLogger();
	const { host } = await createHost(capabilities, logger, config);
	const adapter = trackAdapter(new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath: join(pluginDirectory, "index.mjs") }));
	await adapter.load();
	await adapter.setup(host);

	return { adapter, host, entries };
}

function messages(entries: RecordedLogEntry[]): string[] {
	return entries.map((entry) => entry.message);
}

describe("plugin worker bridge", () => {
	test("runs setup in the worker and forwards host calls to the real host", async () => {
		const { entries } = await startWorker(
			`export default {
				async setup(host) {
					host.logger.info("config", { value: host.config.greeting });
					host.logger.info("media", { media: await host.media.get("missing-media") });
				},
			};
			`,
			["mediaRead"],
			{ greeting: "hello" },
		);

		expect(entries).toEqual([
			{ level: "info", message: "config", meta: { value: "hello" } },
			{ level: "info", message: "media", meta: { media: null } },
		]);
	});

	test("holds void registrations until setup resolves, then registers them in order", async () => {
		const directory = await directories.createDirectory();
		const pluginDirectory = await writePluginPackage(directory, {
			"index.mjs": `export default {
				async setup(host) {
					host.events.on("plugin.enabled", () => host.logger.info("first"));
					host.events.on("plugin.enabled", () => host.logger.info("second"));
					host.logger.info("registered");
					await new Promise((resolve) => setTimeout(resolve, 300));
					host.logger.info("setup-done");
				},
			};
			`,
		});
		const { logger, entries } = createRecordingLogger();
		const { host } = await createHost(["eventHandler"], logger);
		const adapter = trackAdapter(new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath: join(pluginDirectory, "index.mjs") }));
		await adapter.load();
		const started = adapter.setup(host);

		await waitFor(() => messages(entries).includes("registered"));
		// Setup is still running: the registrations are queued, so the event reaches no handler.
		await pluginEventBus.emit("plugin.enabled", { pluginId: PLUGIN_ID });
		expect(messages(entries)).not.toContain("first");
		await started;
		await pluginEventBus.emit("plugin.enabled", { pluginId: PLUGIN_ID });
		expect(messages(entries)).toEqual(["registered", "setup-done", "first", "second"]);
	});

	test("rehydrates a host error in the worker with the same category and code", async () => {
		const { entries } = await startWorker(
			`export default {
				async setup(host) {
					try {
						await host.metadata.get("meta-1");
					} catch (error) {
						host.logger.info("caught", { category: error.category, code: error.code });
					}
				},
			};
			`,
			["mediaRead"],
		);

		expect(entries).toEqual([{ level: "info", message: "caught", meta: { category: "validation", code: "plugin.capability_undeclared" } }]);
	});

	test("rehydrates a plugin domain error in the main thread with params intact", async () => {
		const { adapter } = await startWorker(
			`import { DomainError } from "${DOMAIN_ERRORS_MODULE}";
			export default {
				async setup(host) {
					host.events.on("plugin.enabled", () => {
						throw new DomainError("conflict", "duplicate artifact", { code: "plugin.artifact_candidate_invalid", params: { kind: "sprite" } });
					});
				},
			};
			`,
			["eventHandler"],
		);

		// The fixture registers exactly one function, and worker callback ids start at 1.
		const failure: unknown = await adapter.invokeCallback(1, []).catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(DomainError);
		expect(failure).toMatchObject({ category: "conflict", code: "plugin.artifact_candidate_invalid", params: { kind: "sprite" } });
	});

	test("keeps the SDK hook rejection class across the bridge", async () => {
		const { adapter } = await startWorker(
			`import { rejectPluginHook } from "${SDK_HOOKS_MODULE}";
			export default {
				async setup(host) {
					host.events.on("plugin.enabled", () => rejectPluginHook("refused by the plugin"));
				},
			};
			`,
			["eventHandler"],
		);

		const failure: unknown = await adapter.invokeCallback(1, []).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(PluginHookRejection);
		expect(failure).toHaveProperty("name", "PluginHookRejection");
	});

	test("an aborted callback rejects the caller and runs no later host call", async () => {
		const calls: string[] = [];
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { logger, entries } = createRecordingLogger();
		const host = {
			apiVersion: 1,
			capabilities: ["eventHandler", "mediaRead"],
			config: {},
			logger,
			events: { on: () => undefined },
			media: {
				get: async (mediaFileId: string) => {
					calls.push(mediaFileId);
					if (mediaFileId === "slow") await gate;

					return null;
				},
			},
		} as unknown as PluginHost;
		const directory = await directories.createDirectory();
		const pluginDirectory = await writePluginPackage(directory, {
			"index.mjs": `export default {
				async setup(host) {
					host.events.on("plugin.enabled", async () => {
						try { await host.media.get("slow"); } catch { host.logger.info("caught-abort"); }
						try { await host.media.get("after"); } catch { host.logger.info("after-refused"); }
					});
				},
			};
			`,
		});
		const adapter = trackAdapter(new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath: join(pluginDirectory, "index.mjs") }));
		await adapter.load();
		await adapter.setup(host);

		const reason = new DomainError("timeout", "The caller went away", { code: "worker.cancelled" });
		const controller = new AbortController();
		// The fixture registers exactly one function, and worker callback ids start at 1.
		const outcome = adapter.invokeCallback(1, [], { signal: controller.signal });
		await waitFor(() => calls.includes("slow"));
		controller.abort(reason);

		await expect(outcome).rejects.toBe(reason);
		await waitFor(() => messages(entries).includes("after-refused"));
		expect(calls).toEqual(["slow"]);
		expect(messages(entries)).toContain("caught-abort");
		release();
	});

	test("restores the captured request context for host calls of a callback", async () => {
		const { adapter } = await startWorker(
			`export default {
				async setup(host) {
					host.events.on("plugin.enabled", async () => {
						await host.history.stats({});
					});
				},
			};
			`,
			["eventHandler", "historyRead"],
		);
		const context = {
			pluginId: PLUGIN_ID,
			user: { id: "user-1", role: "admin" },
			profileId: "profile-1",
			isPublic: false,
		};

		// Without a request context the history capability refuses, exactly as in process.
		await expect(adapter.invokeCallback(1, [])).rejects.toMatchObject({ code: "plugin.history_context_required" });
		await expect(runWithPluginRequestContext(context, () => adapter.invokeCallback(1, []))).resolves.toBeUndefined();
	});

	test("a terminate during the setup flush never revives the adapter", async () => {
		let entered = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { logger } = createRecordingLogger();
		const host = {
			apiVersion: 1,
			capabilities: ["eventHandler"],
			config: {},
			logger,
			events: {
				on: () => {
					entered = true;

					return gate;
				},
			},
		} as unknown as PluginHost;
		const directory = await directories.createDirectory();
		const pluginDirectory = await writePluginPackage(directory, {
			"index.mjs": `export default {
				async setup(host) {
					host.events.on("plugin.enabled", () => undefined);
				},
			};
			`,
		});
		const adapter = trackAdapter(new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath: join(pluginDirectory, "index.mjs") }));
		await adapter.load();
		const started = adapter.setup(host);
		const setupFailure = started.catch((error: unknown) => error);
		await waitFor(() => entered);

		adapter.terminate();
		release();

		expect(await setupFailure).toMatchObject({ code: "plugin.lifecycle_unavailable" });
		// The flush that was still running when the adapter died must not report the adapter ready.
		await expect(adapter.invokeCallback(1, [])).rejects.toMatchObject({ code: "plugin.lifecycle_unavailable" });
	});

	test("refuses an unbridged host surface instead of returning a Promise", async () => {
		const { entries } = await startWorker(
			`export default {
				async setup(host) {
					try {
						host.hooks.beforeMetadataSave(() => undefined);
					} catch (error) {
						host.logger.info("hook-refused", { code: error.code });
					}
				},
			};
			`,
			["eventHandler"],
		);

		expect(entries).toEqual([{ level: "info", message: "hook-refused", meta: { code: "plugin.isolation_unsupported" } }]);
	});

	test("runs a callback argument through a host call", async () => {
		const { entries } = await startWorker(
			`export default {
				async setup(host) {
					await host.storage.update("count", (current) => (typeof current === "number" ? current + 1 : 1));
					host.logger.info("stored", { value: await host.storage.get("count") });
				},
			};
			`,
			["storage"],
		);

		expect(entries).toEqual([{ level: "info", message: "stored", meta: { value: 1 } }]);
	});

	test("releases a callback once the host call that received it settles", async () => {
		let held: ((value: number) => Promise<unknown>) | undefined;
		const { logger } = createRecordingLogger();
		const host = {
			apiVersion: 1,
			capabilities: [],
			config: {},
			logger,
			storage: {
				update: (_key: string, updater: (value: number) => Promise<unknown>) => {
					held = updater;
				},
			},
		} as unknown as PluginHost;
		const directory = await directories.createDirectory();
		const pluginDirectory = await writePluginPackage(directory, {
			"index.mjs": `export default {
				async setup(host) {
					await host.storage.update("key", (current) => current + 1);
				},
			};
			`,
		});
		const adapter = trackAdapter(new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath: join(pluginDirectory, "index.mjs") }));
		await adapter.load();
		await adapter.setup(host);
		if (!held) throw new Error("The fixture did not hand a callback to the host");

		// The call is over: its callback is gone, so a host that kept it cannot run plugin code any more.
		const failure: unknown = await held(1).catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "plugin.lifecycle_unavailable" });
	});

	test("restarts a worker that keeps missing callback deadlines", async () => {
		const failures: Error[] = [];
		let registered: (() => Promise<void>) | undefined;
		const { logger } = createRecordingLogger();
		const host = {
			apiVersion: 1,
			capabilities: ["eventHandler"],
			config: {},
			logger,
			events: {
				on: (_event: string, handler: () => Promise<void>) => {
					registered = handler;
				},
			},
		} as unknown as PluginHost;
		const directory = await directories.createDirectory();
		const pluginDirectory = await writePluginPackage(directory, {
			"index.mjs": `export default {
				async setup(host) {
					host.events.on("plugin.enabled", async () => {
						await new Promise(() => undefined);
					});
				},
			};
			`,
		});
		const adapter = trackAdapter(
			new PluginWorkerAdapter({
				pluginId: PLUGIN_ID,
				entryPath: join(pluginDirectory, "index.mjs"),
				callTimeoutMs: 50,
				onFailure: (error) => failures.push(error),
			}),
		);
		await adapter.load();
		await adapter.setup(host);
		if (!registered) throw new Error("The fixture did not register its handler");

		for (let attempt = 0; attempt < 3; attempt++) {
			await expect(registered()).rejects.toMatchObject({ code: "plugin.lifecycle_timeout" });
		}

		expect(failures).toHaveLength(1);
		expect(failures[0]).toMatchObject({ code: "plugin.lifecycle_timeout" });
		await expect(adapter.invokeCallback(1, [])).rejects.toMatchObject({ code: "plugin.lifecycle_unavailable" });
	});

	test("stops the setup flush at the first failed registration", async () => {
		const registrations: string[] = [];
		const { logger } = createRecordingLogger();
		const host = {
			apiVersion: 1,
			capabilities: ["eventHandler"],
			config: {},
			logger,
			events: {
				on: (event: string) => {
					registrations.push(event);
					if (event === "plugin.enabled") {
						throw new DomainError("validation", "refused registration", { code: "plugin.capability_undeclared" });
					}
				},
			},
		} as unknown as PluginHost;
		const directory = await directories.createDirectory();
		const pluginDirectory = await writePluginPackage(directory, {
			"index.mjs": `export default {
				async setup(host) {
					host.events.on("plugin.enabled", () => undefined);
					host.events.on("plugin.disabled", () => undefined);
				},
			};
			`,
		});
		const adapter = trackAdapter(new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath: join(pluginDirectory, "index.mjs") }));
		await adapter.load();

		await expect(adapter.setup(host)).rejects.toMatchObject({ code: "plugin.capability_undeclared" });
		// In process, the throw aborts setup: the second registration never runs.
		expect(registrations).toEqual(["plugin.enabled"]);
	});
});
