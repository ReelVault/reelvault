import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
	PLUGIN_MAX_HTTP_ROUTES,
	PLUGIN_MAX_JOBS,
	PLUGIN_MAX_MEDIA_ANALYZERS,
	PLUGIN_MAX_PROVIDERS,
	PLUGIN_MAX_SCHEDULED_TASKS,
	PLUGIN_MAX_SUBTITLE_PROVIDERS,
} from "@reelvault/sdk/common/plugin-runtime-limits";
import type { MetadataProvider, PluginHttpRoute, PluginNotificationChannel } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { dispatchNotificationToChannels } from "@/plugins/runtime/notification-channel.registry";
import { createPluginRooms } from "@/plugins/runtime/plugin.rooms";
import { pluginServicesBus } from "@/system/extensions/plugin.services";
import { DomainError } from "@/utils/errors/domain.errors";
import { workerService } from "@/workers/worker.service";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { createProvider, createSubtitleProvider } from "../../../../tests/helpers/plugin-entities.fixture";
import { PluginScope } from "./plugin.scope";

/** The registration-limit code thrown by `register`, or undefined when it succeeds. */
function limitCodeOf(register: () => void): string | undefined {
	try {
		register();
	} catch (error) {
		return error instanceof DomainError && error.category === "validation" ? error.code : undefined;
	}

	return undefined;
}

describe("PluginScope registration", () => {
	let scope: PluginScope;

	beforeEach(() => {
		scope = new PluginScope();
	});

	test("enforces declared capabilities at use time", () => {
		scope.setDeclaredCapabilities(["mediaRead"]);
		scope.useCapability("mediaRead");
		expect(() => scope.useCapability("storage")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.capability_undeclared" }),
		);
	});

	test("refuses a declared capability the administrator did not grant", () => {
		scope.setDeclaredCapabilities(["mediaRead", "storage"]);
		scope.setGrant(["mediaRead"], false);

		scope.useCapability("mediaRead");
		expect(scope.hasCapability("storage")).toBe(false);
		expect(() => scope.useCapability("storage")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.capability_not_granted" }),
		);
		expect(() => scope.useCapability("httpFetch")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.capability_undeclared" }),
		);
	});

	test("refuses a notification channel until the plugin id is bound, then delivers to it until cleanup", async () => {
		const delivered: string[] = [];
		const channel: PluginNotificationChannel = {
			id: "webhook",
			deliver: (notification) => {
				delivered.push(notification.title);

				return Promise.resolve();
			},
		};
		const notify = () => dispatchNotificationToChannels({ id: "n-1", userId: "user-1", type: "test", title: "Hello" });

		expect(() => scope.registerNotificationChannelScope(channel)).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.scope_not_bound" }),
		);

		// The loader binds the id before setup(), so channels registered during
		// setup() carry the plugin namespace.
		scope.bindPluginId("org.example.plugin");
		scope.setDeclaredCapabilities(["notificationChannel"]);
		scope.registerNotificationChannelScope(channel);
		await notify();
		expect(delivered).toEqual(["Hello"]);

		await scope.cleanup();
		await notify();
		expect(delivered).toEqual(["Hello"]);
	});

	test("rejects an entity with an empty name or version", () => {
		const broken = { ...createProvider("broken"), name: "" };
		expect(() => scope.addProvider(broken)).toThrow(expect.objectContaining({ category: "validation", code: "plugin.entity_invalid" }));
		expect(() => scope.addAnalyzer({ ...broken, id: "analyzer", analyze: () => ({}) })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.entity_invalid",
			}),
		);
		expect(() => scope.addSubtitleProvider({ ...createSubtitleProvider("ok"), version: "" })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.entity_invalid" }),
		);
	});

	test("rejects duplicate provider and subtitle provider ids", () => {
		scope.addProvider(createProvider("dup"));
		expect(() => scope.addProvider(createProvider("dup"))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.entity_duplicate" }),
		);

		scope.addSubtitleProvider(createSubtitleProvider("sub"));
		expect(() => scope.addSubtitleProvider(createSubtitleProvider("sub"))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.entity_duplicate" }),
		);
	});

	test("validates job names, schedule, and duplicates", () => {
		expect(() => scope.addJob({ name: "", handler: () => undefined })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.job_name_required" }),
		);
		expect(() => scope.addJob({ name: "refresh", schedule: { cron: "0 24 * * *" }, handler: () => undefined })).toThrow(
			expect.objectContaining({ category: "validation", code: "worker.cron_invalid" }),
		);

		scope.addJob({ name: "refresh", handler: () => undefined });
		expect(() => scope.addJob({ name: "refresh", handler: () => undefined })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.job_duplicate" }),
		);
		expect(scope.getJobNames()).toEqual(["refresh"]);
	});

	test("rejects an explicitly empty scheduled task id and a route registered twice", () => {
		expect(() => scope.addScheduledTask({ id: "", name: "x", description: "x", defaultTriggers: [], run: async () => undefined })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.scheduled_task_invalid" }),
		);

		scope.addHttpRoute({ method: "GET", path: "/items", access: "user", handler: async () => ({ body: null }) });
		expect(() => scope.addHttpRoute({ method: "GET", path: "/items", access: "user", handler: async () => ({ body: null }) })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.route_duplicate" }),
		);
	});
});

describe("PluginScope route access", () => {
	test("refuses to register a route without a declared access level and registers nothing", () => {
		const scope = new PluginScope();
		// Runtime guard: a JS plugin can omit the required access level the type now demands.
		const route: PluginHttpRoute = { method: "GET", path: "/items", access: "user", handler: async () => ({ body: null }) };
		Reflect.deleteProperty(route, "access");

		expect(() => scope.addHttpRoute(route)).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.route_access_invalid" }),
		);

		expect(scope.runtimeContributions().routes).toEqual([]);
	});
});

describe("PluginScope room cleanup", () => {
	test("cleanup closes rooms owned by the plugin", async () => {
		const scope = new PluginScope();
		const rooms = createPluginRooms("org.example.rooms", {
			sendToUsers: () => undefined,
			isUserOnline: () => true,
			now: () => 1_000,
		});
		const room = rooms.open("watch-1");
		room.addMember({ userId: "user-1" });
		scope.bindPluginId("org.example.rooms");
		scope.trackRoomScope("org.example.rooms");

		expect(rooms.get("watch-1")).toBe(room);

		await scope.cleanup();

		expect(rooms.get("watch-1")).toBeUndefined();
		expect(rooms.list()).toEqual([]);
	});
});

describe("PluginScope registration limits", () => {
	let scope: PluginScope;

	beforeEach(() => {
		scope = new PluginScope();
	});

	test("caps routes, jobs and scheduled tasks per plugin with a registration-limit code", () => {
		const limits = serverConfig.plugins.registration;

		for (let index = 0; index < limits.maxHttpRoutes; index++) {
			scope.addHttpRoute({ method: "GET", path: `/items/${index}`, access: "user", handler: async () => ({ body: null }) });
		}
		expect(
			limitCodeOf(() =>
				scope.addHttpRoute({ method: "GET", path: "/one-too-many", access: "user", handler: async () => ({ body: null }) }),
			),
		).toBe("plugin.registration_limit.routes");

		for (let index = 0; index < limits.maxJobs; index++) {
			scope.addJob({ name: `job-${index}`, handler: () => undefined });
		}
		expect(limitCodeOf(() => scope.addJob({ name: "one-too-many", handler: () => undefined }))).toBe("plugin.registration_limit.jobs");

		for (let index = 0; index < limits.maxScheduledTasks; index++) {
			scope.addScheduledTask({ id: `task-${index}`, name: "x", description: "x", defaultTriggers: [], run: async () => undefined });
		}
		expect(
			limitCodeOf(() =>
				scope.addScheduledTask({ id: "one-too-many", name: "x", description: "x", defaultTriggers: [], run: async () => undefined }),
			),
		).toBe("plugin.registration_limit.scheduled_tasks");
	});

	test("registration limits match the SDK plugin limits", () => {
		const limits = serverConfig.plugins.registration;

		expect(limits.maxHttpRoutes).toBe(PLUGIN_MAX_HTTP_ROUTES);
		expect(limits.maxJobs).toBe(PLUGIN_MAX_JOBS);
		expect(limits.maxScheduledTasks).toBe(PLUGIN_MAX_SCHEDULED_TASKS);
		expect(limits.maxProviders).toBe(PLUGIN_MAX_PROVIDERS);
		expect(limits.maxSubtitleProviders).toBe(PLUGIN_MAX_SUBTITLE_PROVIDERS);
		expect(limits.maxMediaAnalyzers).toBe(PLUGIN_MAX_MEDIA_ANALYZERS);
	});

	test("caps each handler kind per plugin without sharing one budget across kinds", () => {
		const limits = serverConfig.plugins.registration;

		for (let index = 0; index < limits.maxProviders; index++) {
			scope.addProvider(createProvider(`provider-${index}`));
		}
		expect(limitCodeOf(() => scope.addProvider(createProvider("one-too-many")))).toBe("plugin.registration_limit.providers");

		for (let index = 0; index < limits.maxSubtitleProviders; index++) {
			scope.addSubtitleProvider(createSubtitleProvider(`subtitle-${index}`));
		}
		expect(limitCodeOf(() => scope.addSubtitleProvider(createSubtitleProvider("one-too-many")))).toBe(
			"plugin.registration_limit.subtitle_providers",
		);

		for (let index = 0; index < limits.maxMediaAnalyzers; index++) {
			scope.addAnalyzer({ id: `analyzer-${index}`, name: "A", version: "1.0.0", analyze: () => ({}) });
		}
		expect(limitCodeOf(() => scope.addAnalyzer({ id: "one-too-many", name: "A", version: "1.0.0", analyze: () => ({}) }))).toBe(
			"plugin.registration_limit.analyzers",
		);
	});
});

describe("PluginScope lifecycle", () => {
	let scope: PluginScope;

	beforeEach(() => {
		scope = new PluginScope();
	});

	test("enqueueJob rejects names that were never registered", async () => {
		await expect(scope.enqueueJob("org.reelvault.x", "missing", {})).rejects.toMatchObject({
			category: "validation",
			code: "plugin.job_not_registered",
			params: { job: "missing" },
		});
		await expect(scope.enqueueJobs("org.reelvault.x", "missing", [{ data: {} }])).rejects.toMatchObject({
			category: "validation",
			code: "plugin.job_not_registered",
			params: { job: "missing" },
		});
	});

	test("disposes every provider, subtitle provider and analyzer and stops event delivery on cleanup", async () => {
		const { pluginEventBus } = await import("../../../system/extensions/plugin.events");
		const calls: string[] = [];
		const provider = {
			...createProvider("p1"),
			dispose: () => {
				calls.push("provider");
			},
		};
		const subtitle = {
			...createSubtitleProvider("s1"),
			dispose: () => {
				calls.push("subtitle");
			},
		};
		const analyzer = {
			id: "a1",
			name: "A1",
			version: "1.0.0",
			analyze: () => ({}),
			dispose: () => {
				calls.push("analyzer");
			},
		};
		scope.addProvider(provider);
		scope.addSubtitleProvider(subtitle);
		scope.addAnalyzer(analyzer);
		scope.subscribe("org.reelvault.x", "plugin.enabled", ({ pluginId }) => {
			if (pluginId === "org.reelvault.x") calls.push("event");
		});

		await pluginEventBus.emit("plugin.enabled", { pluginId: "org.reelvault.x" });
		expect(calls).toEqual(["event"]);

		calls.length = 0;
		await scope.cleanup();
		expect(calls.toSorted()).toEqual(["analyzer", "provider", "subtitle"]);

		calls.length = 0;
		await pluginEventBus.emit("plugin.enabled", { pluginId: "org.reelvault.x" });
		expect(calls).toEqual([]);
	});

	test("swallows disposal errors so remaining entities still dispose", async () => {
		const calls: string[] = [];
		const broken = {
			...createProvider("broken"),
			dispose: () => {
				throw new Error("dispose failed");
			},
		};
		const healthy = {
			...createProvider("healthy"),
			dispose: () => {
				calls.push("healthy");
			},
		};
		scope.addProvider(broken);
		scope.addProvider(healthy);

		await scope.cleanup();
		expect(calls).toEqual(["healthy"]);
	});
});

describe("PluginScope job registration", () => {
	let scope: PluginScope;
	let registerWorkerStub: MethodStub;

	beforeEach(() => {
		scope = new PluginScope();
		// Registrations leave the process into the global worker registry, so they
		// are stubbed for the duration of each test and restored afterwards.
		registerWorkerStub = stubMethod(workerService, "registerWorker", () => undefined);
	});

	afterEach(() => {
		registerWorkerStub.restore();
	});

	test("registerJobs records namespaced job and scheduled-task ids", async () => {
		scope.bindPluginId("org.reelvault.jobs");
		scope.addJob({ name: "refresh", handler: () => undefined });
		scope.addScheduledTask({
			id: "nightly",
			name: "Nightly",
			description: "nightly cleanup",
			defaultTriggers: [],
			run: async () => undefined,
		});

		await scope.registerJobs("org.reelvault.jobs");

		expect(scope.getRegisteredJobIds()).toEqual(["org.reelvault.jobs:refresh", "org.reelvault.jobs:nightly"]);
		expect(scope.getJobNames()).toEqual(["refresh", "nightly"]);
		expect(registerWorkerStub.calls[0]?.[0]).toMatchObject({
			id: "org.reelvault.jobs:refresh",
			category: "plugins",
			defaultTriggers: [],
		});
		expect(registerWorkerStub.calls[1]?.[0]).toMatchObject({
			id: "org.reelvault.jobs:nightly",
			name: "Nightly",
			description: "nightly cleanup",
			category: "plugins",
			defaultTriggers: [],
		});
	});

	test("cleanup unregisters each registered job and task exactly once and clears their ids", async () => {
		const registered = new Set<string>();
		const unregistrations = new Map<string, number>();
		const extraStubs = [
			stubMethod(workerService, "registerWorker", (definition: { id: string }) => {
				registered.add(definition.id);
			}),
			stubMethod(workerService, "getDefinitions", () => [...registered].map((id) => ({ id }))),
			stubMethod(workerService, "unregisterWorker", (workerId: string) => {
				unregistrations.set(workerId, (unregistrations.get(workerId) ?? 0) + 1);

				return registered.delete(workerId);
			}),
		];

		try {
			scope.bindPluginId("org.reelvault.cleanup-once");
			scope.addJob({ name: "refresh", handler: () => undefined });
			scope.addScheduledTask({
				id: "nightly",
				name: "Nightly",
				description: "nightly cleanup",
				defaultTriggers: [],
				run: async () => undefined,
			});

			await scope.registerJobs("org.reelvault.cleanup-once");
			await scope.cleanup();
			// A second cleanup (failed-load handling followed by unload) must not
			// unregister anything again.
			await scope.cleanup();

			expect([...registered]).toEqual([]);
			expect(scope.getRegisteredJobIds()).toEqual([]);
			expect([...unregistrations.entries()].toSorted((a, b) => a[0].localeCompare(b[0]))).toEqual([
				["org.reelvault.cleanup-once:nightly", 1],
				["org.reelvault.cleanup-once:refresh", 1],
			]);
		} finally {
			for (const stub of extraStubs.toReversed()) stub.restore();
		}
	});

	test("assigns server-owned job and trigger ids at setup and includes tasks in job names", async () => {
		scope.bindPluginId("org.reelvault.ids");
		const job = scope.addJob({
			title: "Nightly cleanup",
			triggers: [{ type: "daily", timeOfDay: "03:00" }],
			handler: () => undefined,
		});
		scope.addScheduledTask({
			defaultTriggers: [{ type: "interval", intervalMinutes: 30 }],
			run: async () => "refreshed",
		});

		expect(job).toEqual({
			id: "org.reelvault.ids:job-1",
			name: "job-1",
			triggerIds: ["trigger-1"],
		});
		expect(scope.getJobNames()).toEqual(["job-1", "task-1"]);
		await scope.registerJobs("org.reelvault.ids");
		expect(scope.getRegisteredJobIds()).toEqual(["org.reelvault.ids:job-1", "org.reelvault.ids:task-1"]);
		expect(registerWorkerStub.calls[0]?.[0]).toMatchObject({
			id: "org.reelvault.ids:job-1",
			name: "Nightly cleanup",
			defaultTriggers: [{ id: "trigger-1", type: "daily", timeOfDay: "03:00" }],
		});
		expect(registerWorkerStub.calls[1]?.[0]).toMatchObject({
			id: "org.reelvault.ids:task-1",
			name: "task-1",
			defaultTriggers: [{ id: "trigger-2", type: "interval", intervalMinutes: 30 }],
		});
	});
});

describe("PluginScope unified job namespace", () => {
	let scope: PluginScope;
	let registerWorkerStub: MethodStub;

	beforeEach(() => {
		scope = new PluginScope();
		registerWorkerStub = stubMethod(workerService, "registerWorker", () => undefined);
	});

	afterEach(() => {
		registerWorkerStub.restore();
	});

	test("refuses collisions across jobs and scheduled tasks in one worker namespace", () => {
		scope.bindPluginId("org.reelvault.collide");
		scope.addJob({ name: "cleanup-intros", handler: () => undefined });

		expect(() =>
			scope.addScheduledTask({
				id: "cleanup-intros",
				name: "Cleanup",
				run: async () => undefined,
			}),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.scheduled_task_failed",
				params: { plugin: "org.reelvault.collide" },
			}),
		);

		const reverse = new PluginScope();
		reverse.bindPluginId("org.reelvault.collide");
		reverse.addScheduledTask({ id: "cleanup-intros", name: "Cleanup", run: async () => undefined });

		expect(() => reverse.addJob({ name: "cleanup-intros", handler: () => undefined })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.job_duplicate",
				params: { job: "cleanup-intros" },
			}),
		);
	});

	test("generated job names skip ids already taken by a scheduled task", () => {
		scope.bindPluginId("org.reelvault.skip");
		scope.addScheduledTask({ id: "job-1", run: async () => undefined });

		const first = scope.addJob({ handler: () => undefined });
		const second = scope.addJob({ handler: () => undefined });

		expect(first.name).toBe("job-2");
		expect(second.name).toBe("job-3");
	});

	test("keeps legacy scheduled task namespacing and preserves its name and description", async () => {
		scope.bindPluginId("org.reelvault.tasks");
		scope.addScheduledTask({
			id: "org.reelvault.tasks.cleanup",
			name: "Cleanup",
			description: "Nightly cleanup",
			defaultTriggers: [],
			run: async () => undefined,
		});

		await scope.registerJobs("org.reelvault.tasks");

		expect(scope.getRegisteredJobIds()).toEqual(["org.reelvault.tasks:org.reelvault.tasks.cleanup"]);
		expect(registerWorkerStub.calls[0]?.[0]).toMatchObject({
			id: "org.reelvault.tasks:org.reelvault.tasks.cleanup",
			name: "Cleanup",
			description: "Nightly cleanup",
		});
	});

	test("normalizes legacy schedule.defaultTriggers ids when registering a named job", async () => {
		scope.bindPluginId("org.reelvault.legacy-trigger");
		const job = scope.addJob({
			name: "legacy",
			schedule: { defaultTriggers: [{ type: "startup" }] },
			handler: () => undefined,
		});

		expect(job.triggerIds).toEqual(["trigger-1"]);
		await scope.registerJobs("org.reelvault.legacy-trigger");
		expect(registerWorkerStub.calls[0]?.[0]).toMatchObject({
			id: "org.reelvault.legacy-trigger:legacy",
			defaultTriggers: [{ id: "trigger-1", type: "startup" }],
		});
	});
});

describe("PluginScope accessors", () => {
	let scope: PluginScope;

	beforeEach(() => {
		scope = new PluginScope();
	});

	test("stores runtime directory and ui manifest accessors", () => {
		expect(scope.getRuntimeDirectory()).toBeUndefined();
		scope.setRuntimeDirectory("/tmp/mirror");
		expect(scope.getRuntimeDirectory()).toBe("/tmp/mirror");

		expect(scope.getUiManifest()).toBeUndefined();
		scope.setUiManifest({ name: "UI", version: "1.0.0", entry: "./ui.js" });
		expect(scope.getUiManifest()?.name).toBe("UI");
	});

	test("carries the manifest's declared outbound hosts and quotas", () => {
		expect(scope.getHttpHosts()).toBeUndefined();
		scope.setHttpHosts(["api.example"]);
		expect(scope.getHttpHosts()).toEqual(["api.example"]);
		scope.setHttpHosts(undefined);
		expect(scope.getHttpHosts()).toBeUndefined();

		expect(scope.getQuotas()).toBeUndefined();
		scope.setQuotas({ storageBytes: 1024, httpRequestsPerMinute: 60 });
		expect(scope.getQuotas()).toEqual({ storageBytes: 1024, httpRequestsPerMinute: 60 });
	});

	test("snapshots the routes, jobs and providers setup registered", () => {
		scope.addProvider(createProvider("catalog"));
		scope.addSubtitleProvider(createSubtitleProvider("subtitles"));
		scope.addJob({ name: "refresh", handler: () => undefined });
		scope.addHttpRoute({ method: "GET", path: "/items", access: "admin", handler: async () => ({ body: null }) });

		expect(scope.runtimeContributions()).toEqual({
			routes: [{ method: "GET", path: "/items", access: "admin" }],
			events: [],
			jobs: ["refresh"],
			operations: [],
			providers: [
				{ id: "catalog", kind: "metadata" },
				{ id: "subtitles", kind: "subtitle" },
			],
		});
	});
});

describe("PluginScope service cleanup", () => {
	const pluginId = "org.reelvault.services";

	afterEach(() => pluginServicesBus.offPlugin(pluginId));

	test("cleanup drops the plugin's services so consumers fail closed", async () => {
		const scope = new PluginScope();
		scope.bindPluginId(pluginId);
		pluginServicesBus.provide(pluginId, { id: "org.example.store", version: "1.0.0" }, { value: 1 });
		expect(pluginServicesBus.list()).toHaveLength(1);

		await scope.cleanup();

		expect(pluginServicesBus.list()).toEqual([]);
		expect(() => pluginServicesBus.require("org.example.store")).toThrow(expect.objectContaining({ code: "plugin.service_missing" }));
	});
});

describe("PluginScope provider HTTP", () => {
	let scope: PluginScope;

	beforeEach(() => {
		scope = new PluginScope();
	});

	afterEach(async () => {
		await scope.cleanup();
	});

	/** A provider whose initialize fetches one URL through the http client it is handed. */
	function providerFetching(url: string): MetadataProvider {
		return {
			...createProvider("fetcher"),
			initialize: async ({ http }) => {
				await http(url);
			},
		};
	}

	test("a provider cannot fetch when its plugin did not declare the httpFetch capability", async () => {
		scope.setDeclaredCapabilities(["mediaRead"]);
		scope.addProvider(providerFetching("https://api.example/catalog"));

		await expect(scope.initializeProviders({})).rejects.toMatchObject({
			category: "validation",
			code: "plugin.capability_undeclared",
		});
	});

	test("a provider cannot fetch a host the manifest did not declare", async () => {
		scope.setDeclaredCapabilities(["httpFetch"]);
		scope.setHttpHosts(["api.example"]);
		scope.addProvider(providerFetching("http://undeclared.example/file"));

		await expect(scope.initializeProviders({})).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.http.host_not_declared",
		});
	});

	test("a provider cannot fetch any host when its manifest declared an empty host list", async () => {
		scope.setDeclaredCapabilities(["httpFetch"]);
		scope.setHttpHosts([]);
		scope.addProvider(providerFetching("https://api.example/catalog"));

		await expect(scope.initializeProviders({})).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.http.host_not_declared",
		});
	});

	test("a provider without declared hosts fetches through the legacy unrestricted path", async () => {
		scope.setDeclaredCapabilities(["httpFetch"]);
		let status = 0;
		const fetchStub = stubMethod(globalThis, "fetch", () => Promise.resolve(new Response("ok")));
		scope.addProvider({
			...createProvider("legacy-fetcher"),
			initialize: async ({ http }) => {
				status = (await http("http://1.1.1.1/catalog")).status;
			},
		});

		try {
			await scope.initializeProviders({});
		} finally {
			fetchStub.restore();
		}

		expect(status).toBe(200);
	});
});
