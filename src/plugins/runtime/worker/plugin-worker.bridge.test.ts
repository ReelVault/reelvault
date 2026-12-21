import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { Logger } from "@reelvault/sdk/common/logger";
import {
	type MediaAnalyzer,
	type PluginCapabilityName,
	PluginHookRejection,
	type PluginHost,
	type PluginMediaFile,
} from "@reelvault/sdk/plugin";

import { createPluginHost } from "@/plugins/lifecycle/host/plugin-host.factory";
import { runWithPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { PluginScope } from "@/plugins/lifecycle/host/plugin.scope";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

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

/** Writes one fixture package, loads it against an already-built host and returns the adapter. */
async function startWorkerWithHost(source: string, host: PluginHost): Promise<PluginWorkerAdapter> {
	const directory = await directories.createDirectory();
	const pluginDirectory = await writePluginPackage(directory, { "index.mjs": source });
	const adapter = trackAdapter(new PluginWorkerAdapter({ pluginId: PLUGIN_ID, entryPath: join(pluginDirectory, "index.mjs") }));
	await adapter.load();
	await adapter.setup(host);

	return adapter;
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
						host.routes.register({});
					} catch (error) {
						host.logger.info("route-refused", { code: error.code });
					}
				},
			};
			`,
			["eventHandler"],
		);

		expect(entries).toEqual([{ level: "info", message: "route-refused", meta: { code: "plugin.isolation_unsupported" } }]);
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

	test("crosses a Response with its status, headers and body", async () => {
		const requests: Array<{ input: unknown; init: unknown }> = [];
		const { logger, entries } = createRecordingLogger();
		const host = {
			apiVersion: 1,
			capabilities: ["httpFetch"],
			config: {},
			logger,
			http: {
				fetch: async (input: unknown, init: unknown) => {
					requests.push({ input, init });

					return String(input).endsWith("/empty")
						? new Response(null, { status: 204 })
						: new Response("payload", { status: 201, headers: { "x-parity": "yes", "content-type": "text/plain" } });
				},
			},
		} as unknown as PluginHost;
		await startWorkerWithHost(
			`export default {
				async setup(host) {
					const response = await host.http.fetch(new URL("https://example.test/data"), { headers: new Headers({ accept: "application/json" }) });
					host.logger.info("response", {
						status: response.status,
						ok: response.ok,
						header: response.headers.get("x-parity"),
						body: await response.text(),
					});
					const empty = await host.http.fetch("https://example.test/empty");
					host.logger.info("empty", { status: empty.status, body: await empty.text() });
				},
			};`,
			host,
		);

		// The URL crossed as a string and the Headers instance as its entries; the worker refused nothing.
		expect(requests).toEqual([
			{ input: "https://example.test/data", init: { headers: [["accept", "application/json"]] } },
			{ input: "https://example.test/empty", init: undefined },
		]);
		expect(entries).toEqual([
			{ level: "info", message: "response", meta: { status: 201, ok: true, header: "yes", body: "payload" } },
			{ level: "info", message: "empty", meta: { status: 204, body: "" } },
		]);
	});

	test("posts a Response body in the transfer list instead of cloning it", async () => {
		const transferLists: unknown[][] = [];
		const original = Worker.prototype.postMessage;
		const spy = function (this: Worker, message: unknown, transfer?: unknown[]): void {
			// Read the sizes before the post detaches the buffers.
			if (transfer) transferLists.push(transfer.map((item) => (item instanceof ArrayBuffer ? item.byteLength : item)));
			Reflect.apply(original, this, transfer === undefined ? [message] : [message, transfer]);
		};
		Object.defineProperty(Worker.prototype, "postMessage", { value: spy, configurable: true, writable: true });
		const { logger, entries } = createRecordingLogger();
		try {
			const host = {
				apiVersion: 1,
				capabilities: ["httpFetch"],
				config: {},
				logger,
				http: { fetch: async () => new Response(new Uint8Array([1, 2, 3])) },
			} as unknown as PluginHost;
			await startWorkerWithHost(
				`export default {
					async setup(host) {
						const response = await host.http.fetch("https://example.test/bytes");
						host.logger.info("bytes", { length: (await response.arrayBuffer()).byteLength });
					},
				};`,
				host,
			);
		} finally {
			Object.defineProperty(Worker.prototype, "postMessage", { value: original, configurable: true, writable: true });
		}

		// The body buffer crossed in the transfer list (a move), and the worker read every byte.
		expect(transferLists).toEqual([[3]]);
		expect(entries).toEqual([{ level: "info", message: "bytes", meta: { length: 3 } }]);
	});

	test("passes a main-thread function to a callback and runs it when the plugin calls it", async () => {
		const steps: string[] = [];
		let around: ((input: { value: number }, next: () => Promise<{ value: number }>) => Promise<{ value: number }>) | undefined;
		const { logger, entries } = createRecordingLogger();
		const host = {
			apiVersion: 1,
			capabilities: ["discoveryHooks"],
			config: {},
			logger,
			operations: {
				around: (_id: string, handler: typeof around) => {
					around = handler;
				},
			},
		} as unknown as PluginHost;
		await startWorkerWithHost(
			`export default {
				async setup(host) {
					host.operations.around("trending.rank", async (input, next) => {
						host.logger.info("enter", { value: input.value });
						const first = await next();
						const second = await next();
						host.logger.info("exit", { value: first.value, same: first.value === second.value });
						return { value: first.value + 1 };
					});
				},
			};`,
			host,
		);
		if (!around) throw new Error("The fixture did not register its around handler");

		let downstream: Promise<{ value: number }> | undefined;
		const next = (): Promise<{ value: number }> =>
			(downstream ??= (async () => {
				steps.push("next");

				return { value: 7 };
			})());
		const output = await around({ value: 1 }, next);

		expect(steps).toEqual(["next"]);
		expect(output).toEqual({ value: 8 });
		expect(entries).toEqual([
			{ level: "info", message: "enter", meta: { value: 1 } },
			{ level: "info", message: "exit", meta: { value: 7, same: true } },
		]);
	});

	test("rehydrates an error thrown inside a hook with the same code and params", async () => {
		let seek: ((input: unknown) => Promise<unknown>) | undefined;
		const { logger } = createRecordingLogger();
		const host = {
			apiVersion: 1,
			capabilities: ["eventHandler"],
			config: {},
			logger,
			hooks: {
				beforeSeek: (handler: (input: unknown) => Promise<unknown>) => {
					seek = handler;
				},
			},
		} as unknown as PluginHost;
		await startWorkerWithHost(
			`import { DomainError } from "${DOMAIN_ERRORS_MODULE}";
			export default {
				async setup(host) {
					host.hooks.beforeSeek(() => {
						throw new DomainError("validation", "bad seek", {
							code: "plugin.hook_candidate_invalid",
							params: { hook: "beforeSeek", field: "position" },
						});
					});
				},
			};`,
			host,
		);
		if (!seek) throw new Error("The fixture did not register its hook");

		const failure: unknown = await seek({ candidate: { sessionId: "s-1", position: 1 } }).catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(DomainError);
		expect(failure).toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
			params: { hook: "beforeSeek", field: "position" },
		});
	});

	test("keeps a registered analyzer callable after its registration call settles", async () => {
		let analyzer: MediaAnalyzer | undefined;
		const { logger, entries } = createRecordingLogger();
		const host = {
			apiVersion: 1,
			capabilities: ["mediaAnalyzer"],
			config: {},
			logger,
			media: {
				registerAnalyzer: (value: MediaAnalyzer) => {
					analyzer = value;
				},
			},
		} as unknown as PluginHost;
		await startWorkerWithHost(
			`export default {
				async setup(host) {
					class Analyzer {
						constructor() {
							this.id = "retained-analyzer";
							this.name = "Retained";
							this.version = "1.0.0";
						}
						analyze({ logger }) {
							logger.info("analyzed");
							return { source: "retained" };
						}
					}
					await host.media.registerAnalyzer(new Analyzer());
				},
			};`,
			host,
		);
		if (!analyzer) throw new Error("The fixture did not register its analyzer");

		const media = { fileName: "episode.mkv" } as unknown as PluginMediaFile;
		await expect(analyzer.analyze({ media, logger })).resolves.toEqual({ source: "retained" });
		// The second call proves the callbacks outlived the registration call that handed them over.
		await expect(analyzer.analyze({ media, logger })).resolves.toEqual({ source: "retained" });
		// The host's real logger is a class instance whose methods live on the prototype:
		// structured clone alone would drop them and the analyzer would fail on logger.info.
		await expect(analyzer.analyze({ media, logger: createLogger("WorkerBridgeAnalyzer") })).resolves.toEqual({ source: "retained" });
		expect(entries).toEqual([
			{ level: "info", message: "analyzed" },
			{ level: "info", message: "analyzed" },
		]);
	});

	test("releases a host callback once the callback that owned it settles", async () => {
		let around: ((input: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined;
		const { logger, entries } = createRecordingLogger();
		const host = {
			apiVersion: 1,
			capabilities: ["eventHandler", "discoveryHooks"],
			config: {},
			logger,
			events: { on: () => undefined },
			operations: {
				around: (_id: string, handler: typeof around) => {
					around = handler;
				},
			},
		} as unknown as PluginHost;
		const adapter = await startWorkerWithHost(
			`export default {
				async setup(host) {
					host.events.on("plugin.enabled", async () => {
						try {
							await globalThis.heldNext();
						} catch (error) {
							host.logger.info("late-next", { code: error.code });
						}
					});
					host.operations.around("trending.rank", async (_input, next) => {
						globalThis.heldNext = next;
						await next();
					});
				},
			};`,
			host,
		);
		if (!around) throw new Error("The fixture did not register its around handler");

		await around({}, async () => ({}));
		// The around callback is over: the `next` it handed out must not be callable any more.
		await adapter.invokeCallback(1, []);

		expect(entries).toEqual([{ level: "info", message: "late-next", meta: { code: "plugin.lifecycle_unavailable" } }]);
	});

	test("refuses an abort signal on http.fetch instead of dropping it", async () => {
		const { entries } = await startWorker(
			`export default {
				async setup(host) {
					try {
						await host.http.fetch("https://example.test/", { signal: new AbortController().signal });
					} catch (error) {
						host.logger.info("signal-refused", { code: error.code });
					}
				},
			};
			`,
			["httpFetch"],
		);

		expect(entries).toEqual([{ level: "info", message: "signal-refused", meta: { code: "plugin.isolation_unsupported" } }]);
	});
});
