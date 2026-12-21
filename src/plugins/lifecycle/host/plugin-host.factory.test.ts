import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { PlaybackArtifactWrite } from "@reelvault/sdk/common";
import {
	type MediaAnalyzer,
	type MetadataProvider,
	PLUGIN_CAPABILITIES,
	type PluginAccessPolicy,
	type PluginCapabilityName,
	type PluginEventName,
	type PluginHost,
	type PluginHttpRoute,
	type PluginJobDefinition,
	type PluginJobHandle,
	type PluginManifest,
	type PluginNotificationChannel,
	type PluginOperationId,
	type PluginOperationPhase,
	type PluginScheduledTaskDefinition,
	type SubtitleProvider,
} from "@reelvault/sdk/plugin";
import { createPluginTestHost } from "@reelvault/sdk/testing";

import { realtimeService } from "@/modules/realtime/realtime.service";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import type { RegisteredPluginJobIdentity } from "@/plugins/capabilities/plugin.jobs";
import { runWithPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { dispatchNotificationToChannels, registerNotificationChannel } from "@/plugins/runtime/notification-channel.registry";
import { closePluginRooms } from "@/plugins/runtime/plugin.rooms";
import { pluginAuthProviderBus } from "@/system/extensions/plugin.auth-providers";
import { pluginHookBus, type PluginHookName } from "@/system/extensions/plugin.hooks";
import { pluginOperationBus, type PluginOperationRegistration } from "@/system/extensions/plugin.operations";
import { type ErasedPluginPlaybackAuthorization, pluginPlaybackBus } from "@/system/extensions/plugin.playback";
import { pluginServicesBus } from "@/system/extensions/plugin.services";
import { pluginWriteBus } from "@/system/extensions/plugin.write";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { createProvider, createSubtitleProvider } from "../../../../tests/helpers/plugin-entities.fixture";
import { insertUsers, selectNotifications } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createPluginHost } from "./plugin-host.factory";
import { type PluginEventHandlerErased, PluginScope, type PluginScopeApi } from "./plugin.scope";

// Media, metadata, artifacts and notifications run against the migrated test database, so
// each capability reads or writes real rows. Stubbed: the realtime broadcast, which leaves
// the process (its payload is the assertion). The scope is a recorder of capability use:
// the gating of each capability is what these tests check.
const db = useTestDatabase();

class ScopeSpy implements PluginScopeApi {
	private readonly channelUnregisters: Array<() => void> = [];
	private readonly capabilities = new Set<PluginCapabilityName>();
	readonly playbackAuthorizations: Array<{ pluginId: string; authorization: ErasedPluginPlaybackAuthorization }> = [];
	readonly roomScopes: string[] = [];

	declarePlaybackCapability(): void {
		this.capabilities.add("playbackAuthorize");
	}

	declareCapability(name: PluginCapabilityName): void {
		this.capabilities.add(name);
	}

	hasCapability(name: PluginCapabilityName): boolean {
		return this.capabilities.has(name);
	}

	registerPlaybackAuthorization(pluginId: string, authorization: ErasedPluginPlaybackAuthorization): void {
		this.playbackAuthorizations.push({ pluginId, authorization });
		// The real scope keeps the slot in the bus; the spy does the same so tests
		// observe what playback runs, not just what the host registered.
		pluginPlaybackBus.register(pluginId, authorization);
	}

	trackRoomScope(pluginId: string): void {
		this.roomScopes.push(pluginId);
	}

	readonly policyRuleCleanups: Array<() => void> = [];

	trackPolicyRule(unregister: () => void): void {
		this.policyRuleCleanups.push(unregister);
	}

	registerNotificationChannelScope(channel: PluginNotificationChannel): void {
		// Register into the real in-process registry so a test can observe delivery.
		this.channelUnregisters.push(registerNotificationChannel("org.reelvault.hosted", channel));
	}

	cleanupNotificationChannels(): void {
		for (const unregister of this.channelUnregisters.splice(0).toReversed()) unregister();
	}

	readonly used: PluginCapabilityName[] = [];
	readonly providers: MetadataProvider[] = [];
	readonly analyzers: MediaAnalyzer[] = [];
	readonly subtitleProviders: SubtitleProvider[] = [];
	readonly jobs: PluginJobDefinition[] = [];
	readonly tasks: PluginScheduledTaskDefinition[] = [];
	readonly routes: PluginHttpRoute[] = [];
	readonly subscriptions: Array<{ pluginId: string; event: PluginEventName }> = [];
	readonly hooks: string[] = [];
	readonly policies: PluginAccessPolicy[] = [];
	readonly operations: Array<{ pluginId: string; id: PluginOperationId; phase: PluginOperationPhase }> = [];

	private httpHosts: readonly string[] | undefined = undefined;

	setHttpHosts(hosts: readonly string[] | undefined): void {
		this.httpHosts = hosts;
	}

	getHttpHosts(): readonly string[] | undefined {
		return this.httpHosts;
	}

	private quotas: PluginManifest["quotas"];

	setQuotas(quotas: PluginManifest["quotas"]): void {
		this.quotas = quotas;
	}

	getQuotas(): PluginManifest["quotas"] {
		return this.quotas;
	}

	useCapability(name: PluginCapabilityName): void {
		this.used.push(name);
	}

	addAnalyzer(analyzer: MediaAnalyzer): void {
		this.analyzers.push(analyzer);
	}

	addProvider(provider: MetadataProvider): void {
		this.providers.push(provider);
	}

	addSubtitleProvider(provider: SubtitleProvider): void {
		this.subtitleProviders.push(provider);
	}

	addJob(definition: PluginJobDefinition): RegisteredPluginJobIdentity {
		this.jobs.push(definition);
		const name = definition.name ?? `job-${this.jobs.length}`;

		return { id: `org.reelvault.hosted:${name}`, name, triggerIds: [] };
	}

	addScheduledTask(task: PluginScheduledTaskDefinition): void {
		this.tasks.push(task);
	}

	addHttpRoute(route: PluginHttpRoute): void {
		this.routes.push(route);
	}

	enqueueJob(pluginId: string, name: string): Promise<PluginJobHandle> {
		return Promise.resolve({ id: `${pluginId}:${name}:1`, name });
	}

	enqueueJobs(pluginId: string, name: string): Promise<PluginJobHandle[]> {
		return Promise.resolve([{ id: `${pluginId}:${name}:1`, name }]);
	}

	subscribe(pluginId: string, event: PluginEventName, _handler: PluginEventHandlerErased): void {
		this.subscriptions.push({ pluginId, event });
	}

	subscribeHook(_pluginId: string, name: PluginHookName): void {
		this.hooks.push(name);
	}

	subscribeAccessPolicy(_pluginId: string, policy: PluginAccessPolicy): void {
		this.policies.push(policy);
	}

	subscribeOperation<TId extends PluginOperationId>(registration: PluginOperationRegistration<TId>): void {
		this.operations.push({ pluginId: registration.pluginId, id: registration.id, phase: registration.phase });
	}
}

const pluginLogger: PluginHost["logger"] = {
	trace: () => undefined,
	debug: () => undefined,
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	fatal: () => undefined,
	child: () => pluginLogger,
	time: () => () => undefined,
};

function makeHost(scope: ScopeSpy, manifest?: Pick<PluginManifest, "apiVersion" | "capabilities">): PluginHost {
	return createPluginHost(
		"org.reelvault.hosted",
		pluginLogger,
		{},
		scope,
		manifest ?? { apiVersion: 2, capabilities: [...PLUGIN_CAPABILITIES] },
	);
}

let activeStubs: Array<{ restore(): void }> = [];
let broadcastStub: { calls: unknown[][]; restore(): void };
let sendToUserStub: MethodStub;
let sendSerializedToUsersStub: MethodStub;
let sendSerializedToUsersCalls: Array<[string[], string, string]>;
let sendToProfileStub: MethodStub;
let sendToSessionStub: MethodStub;
let scope: ScopeSpy;
let host: ReturnType<typeof createPluginHost>;
let authorizedHost: ReturnType<typeof createPluginHost>;

function useHostFixtures(): void {
	beforeEach(() => {
		activeStubs = [];
		broadcastStub = stubMethod(realtimeService, "broadcast", (type: string) => type);
		sendToUserStub = stubMethod(realtimeService, "sendToUser", () => undefined);
		sendSerializedToUsersCalls = [];
		sendSerializedToUsersStub = stubMethod(
			realtimeService,
			"sendSerializedToUsers",
			(userIds: Iterable<string>, type: string, payloadJson: string) => {
				// The room hands over a live member view; snapshot it here like the fan-out does.
				sendSerializedToUsersCalls.push([[...userIds], type, payloadJson]);
			},
		);
		sendToProfileStub = stubMethod(realtimeService, "sendToProfile", () => undefined);
		sendToSessionStub = stubMethod(realtimeService, "sendToSession", () => undefined);
		activeStubs.push(broadcastStub, sendToUserStub, sendSerializedToUsersStub, sendToProfileStub, sendToSessionStub);

		scope = new ScopeSpy();
		host = makeHost(scope);
		authorizedHost = host;
	});

	afterEach(() => {
		scope.cleanupNotificationChannels();
		closePluginRooms("org.reelvault.hosted");
		pluginWriteBus.offPlugin("org.reelvault.hosted");
		pluginPlaybackBus.offPlugin("org.reelvault.hosted");
		for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	});
}

describe("createPluginHost", () => {
	useHostFixtures();

	test("media and metadata reads require their read capability and read the stored rows", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/Hosted (2020)/hosted.mkv", "m-hosted");

		await expect(host.media.get(mediaFileId)).resolves.toMatchObject({ id: mediaFileId });
		await expect(host.metadata.findByExternalId("tmdb", "42", "movie")).resolves.toBeNull();
		expect(scope.used).toEqual(["mediaRead", "metadataRead"]);
	});

	test("registration capabilities gate and forward into the scope", async () => {
		await host.providers.register(createProvider("p"));
		await host.subtitles.register(createSubtitleProvider("s"));
		await host.media.registerAnalyzer({ id: "a", name: "A", version: "1.0.0", analyze: () => ({}) });
		await host.jobs.register({ name: "refresh", handler: () => undefined });
		const legacyTasks: { register(task: PluginScheduledTaskDefinition): Promise<void> } = host.tasks;
		await legacyTasks.register({ id: "t", name: "t", description: "t", defaultTriggers: [], run: async () => undefined });
		await host.routes.register({ method: "GET", path: "/p", access: "user", handler: async () => ({ body: null }) });

		expect(scope.used).toEqual(["metadataProvider", "subtitleProvider", "mediaAnalyzer", "jobs", "jobs", "httpRoute"]);
		expect(scope.providers.map((entry) => entry.id)).toEqual(["p"]);
		expect(scope.subtitleProviders.map((entry) => entry.id)).toEqual(["s"]);
		expect(scope.analyzers.map((entry) => entry.id)).toEqual(["a"]);
		expect(scope.jobs.map((entry) => entry.name)).toEqual(["refresh"]);
		expect(scope.tasks.map((entry) => entry.id)).toEqual(["t"]);
		expect(scope.routes).toHaveLength(1);
	});

	test("an artifact written through the host is stored under the plugin's id", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/Hosted (2020)/hosted.mkv", "m-artifact");
		const artifact: PlaybackArtifactWrite = {
			mediaFileId,
			kind: "trickplay",
			contentType: "image/webp",
			content: new Uint8Array([1, 2, 3]),
		};

		await expect(host.artifacts.write(artifact)).resolves.toMatchObject({
			mediaFileId,
			pluginId: "org.reelvault.hosted",
			kind: "trickplay",
		});
		expect(scope.used).toEqual(["artifactsWrite"]);
	});

	test("a notification created through the host is stored for the user and attributed to the plugin", async () => {
		await insertUsers(db.client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });

		await host.notifications.create({ userId: "user-1", type: "info", title: "Hello" });

		expect(await selectNotifications(db.client())).toMatchObject([
			{ userId: "user-1", type: "info", title: "Hello", sourcePluginId: "org.reelvault.hosted" },
		]);
		expect(scope.used).toEqual(["notification"]);
	});

	test("events, hooks, and access policies subscribe through the scope", () => {
		host.events.on("plugin.enabled", () => undefined);
		host.hooks.beforeMetadataSave(() => undefined);
		host.hooks.beforeArtifactCreate(() => undefined);
		host.hooks.beforeMediaRecognition(() => undefined);
		const policy: PluginAccessPolicy = { id: "policy-1", beforeAccess: () => undefined };
		host.access.register(policy);

		expect(scope.subscriptions).toEqual([{ pluginId: "org.reelvault.hosted", event: "plugin.enabled" }]);
		expect(scope.hooks).toEqual(["beforeMetadataSave", "beforeArtifactCreate", "beforeMediaRecognition"]);
		expect(scope.policies).toHaveLength(1);
		expect(scope.used.every((capability) => capability === "eventHandler" || capability === "accessPolicy")).toBe(true);
	});

	test("realtime broadcasts are namespaced per plugin and gated", () => {
		host.realtime.broadcast("progress", { step: 1 });

		expect(scope.used).toEqual(["eventHandler"]);
		expect(broadcastStub.calls[0]?.[0]).toBe("plugin:org.reelvault.hosted:progress");
	});

	test("realtime user, profile and session events are namespaced per plugin", () => {
		host.realtime.sendToUser("user-1", "progress", { step: 2 });
		host.realtime.sendToProfile("profile-1", "progress", { step: 3 });
		host.realtime.sendToSession("session-1", "progress", { step: 4 });

		expect(sendToUserStub.calls[0]?.[1]).toBe("plugin:org.reelvault.hosted:progress");
		expect(sendToProfileStub.calls[0]?.[1]).toBe("plugin:org.reelvault.hosted:progress");
		expect(sendToSessionStub.calls[0]?.[1]).toBe("plugin:org.reelvault.hosted:progress");
	});
});

describe("createPluginHost hooks", () => {
	test("the beforeUserDelete host hook reaches the bus and stays read-only", async () => {
		const realScope = new PluginScope();
		realScope.bindPluginId("org.reelvault.hosted");
		realScope.setDeclaredCapabilities(["eventHandler"]);
		const hooksHost = createPluginHost("org.reelvault.hosted", pluginLogger, {}, realScope, {
			apiVersion: 2,
			capabilities: ["eventHandler"],
		});
		const seen: unknown[] = [];
		try {
			hooksHost.hooks.beforeUserDelete(({ candidate }) => {
				seen.push(candidate);
			});
			const candidate = {
				userId: "user-1",
				email: "user@example.com",
				name: "User",
				role: "user" as const,
				profiles: [{ id: "profile-1", name: "Kid" }],
			};

			const result = await pluginHookBus.run("beforeUserDelete", candidate);

			expect(seen).toEqual([candidate]);
			expect(Object.isFrozen(seen[0])).toBe(true);
			// Read-only: the hook's (typed) empty return leaves the candidate unchanged for the caller.
			expect(result).toEqual(candidate);
		} finally {
			await realScope.cleanup();
		}
	});
});

describe("createPluginHost manifest contract reporting", () => {
	useHostFixtures();

	test("reports the api version and declared capabilities of a v2 manifest, matching the test host", () => {
		const reported = makeHost(new ScopeSpy(), { apiVersion: 2, capabilities: ["storage", "mediaRead"] });
		const testHost = createPluginTestHost({ manifest: { capabilities: ["storage", "mediaRead"], apiVersion: 2 } });

		expect(reported.apiVersion).toBe(2);
		expect(reported.capabilities).toEqual(["storage", "mediaRead"]);
		expect(testHost.apiVersion).toBe(2);
		expect(testHost.capabilities).toEqual(["storage", "mediaRead"]);
	});

	test("reports version 1 and the declared capabilities when the manifest omits apiVersion", () => {
		const reported = makeHost(new ScopeSpy(), { capabilities: ["eventHandler", "storage"] });

		expect(reported.apiVersion).toBe(1);
		expect(reported.capabilities).toEqual(["eventHandler", "storage"]);
	});

	test("refuses a capability call the reported manifest does not declare", async () => {
		const realScope = new PluginScope();
		realScope.bindPluginId("org.reelvault.hosted");
		realScope.setDeclaredCapabilities(["storage"]);
		const narrow = createPluginHost("org.reelvault.hosted", pluginLogger, {}, realScope, {
			apiVersion: 2,
			capabilities: ["storage"],
		});

		await expect(narrow.media.get("file-1")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.capability_undeclared",
			params: { capability: "mediaRead" },
		});
	});
});

describe("createPluginHost rooms", () => {
	useHostFixtures();

	test("host rooms fan out room messages through the plugin's user scope", () => {
		const room = host.realtime.rooms.open("watch-1", { metadata: { mediaFileId: "mf-1" } });
		room.addMember({ userId: "user-1", profileId: "profile-1" });
		room.send("play", { position: 12 });

		expect(scope.used).toEqual(["realtimeRooms", "realtimeRooms", "realtimeRooms"]);
		expect(scope.roomScopes).toEqual(["org.reelvault.hosted"]);
		expect(sendSerializedToUsersCalls).toEqual([
			[["user-1"], "plugin:org.reelvault.hosted:room", '{"roomId":"watch-1","type":"play","data":{"position":12}}'],
		]);
	});

	test("a plugin without realtimeRooms cannot open a room", () => {
		const realScope = new PluginScope();
		realScope.bindPluginId("org.reelvault.hosted");
		realScope.setDeclaredCapabilities(["eventHandler"]);
		const gated = createPluginHost("org.reelvault.hosted", pluginLogger, {}, realScope, { apiVersion: 2, capabilities: ["eventHandler"] });

		expect(() => gated.realtime.rooms.open("watch-1")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.capability_undeclared" }),
		);
		expect(sendSerializedToUsersStub.calls).toEqual([]);
	});
});

describe("createPluginHost notifications and http", () => {
	useHostFixtures();

	test("a notification channel registered through the host receives dispatched notifications", async () => {
		const delivered: string[] = [];
		const channel: PluginNotificationChannel = {
			id: "hosted-channel",
			deliver: (notification) => {
				delivered.push(notification.title);

				return Promise.resolve();
			},
		};

		await host.notificationChannels.register(channel);
		await dispatchNotificationToChannels({ id: "n-hosted", userId: "user-1", type: "info", title: "Plugin delivery" });

		expect(delivered).toEqual(["Plugin delivery"]);
	});

	test("http fetch enforces the manifest request quota", async () => {
		scope.setQuotas({ httpRequestsPerMinute: 1 });
		const fetchStub = stubMethod(globalThis, "fetch", () => Promise.resolve(new Response("ok")));

		try {
			await host.http.fetch("http://1.1.1.1/first");
			await expect(host.http.fetch("http://1.1.1.1/second")).rejects.toMatchObject({
				category: "too_many_requests",
				code: "plugin.http.rate_limited",
			});
		} finally {
			fetchStub.restore();
		}
	});

	test("storage writes enforce the manifest storage quota", async () => {
		scope.setQuotas({ storageBytes: 10 });

		await expect(host.storage.set("settings", "123456789")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.storage_quota_exceeded",
		});
	});

	test("http fetch refuses a host the manifest did not declare", async () => {
		scope.setHttpHosts(["api.example"]);

		await expect(host.http.fetch("http://undeclared.example/file")).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.http.host_not_declared",
		});
	});

	test("http fetch is capability-gated before the guarded fetch rejects a non-http URL", async () => {
		await expect(host.http.fetch("ftp://example.invalid/file")).rejects.toMatchObject({
			category: "validation",
			code: "download.unsupported_protocol",
		});
		expect(scope.used).toEqual(["httpFetch"]);
	});
});

describe("plugin route host capability", () => {
	useHostFixtures();

	test("public routes require an explicit capability instead of the ordinary route grant", async () => {
		const publicRoute: PluginHttpRoute = { method: "POST", path: "/hook", access: "public", handler: async () => ({ body: null }) };
		const realScope = new PluginScope();
		realScope.bindPluginId("org.reelvault.hosted");
		realScope.setDeclaredCapabilities(["httpRoute"]);
		const routeHost = createPluginHost("org.reelvault.hosted", pluginLogger, {}, realScope, { apiVersion: 2, capabilities: ["httpRoute"] });

		expect(() => routeHost.routes.register(publicRoute)).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.capability_undeclared",
				params: { capability: "httpPublicRoute" },
			}),
		);

		scope.declareCapability("httpPublicRoute");
		await makeHost(scope).routes.register(publicRoute);
		expect(scope.used).toEqual(["httpPublicRoute"]);
		expect(scope.routes).toEqual([publicRoute]);
	});
});

describe("discovery read host capabilities", () => {
	useHostFixtures();

	test("metadata.list is gated by metadataRead", async () => {
		await insertMovieMediaFile(db.client(), "/media/Hosted (2020)/listed.mkv", "m-listed");
		const page = await host.metadata.list({ limit: 1 });

		expect(page.map((item) => item.id)).toEqual(["m-listed"]);
		expect(scope.used).toEqual(["metadataRead"]);

		const realScope = new PluginScope();
		realScope.setDeclaredCapabilities([]);
		const closedHost = createPluginHost("org.reelvault.hosted", pluginLogger, {}, realScope, { apiVersion: 2, capabilities: [] });
		await expect(closedHost.metadata.list({})).rejects.toMatchObject({
			category: "validation",
			code: "plugin.capability_undeclared",
			params: { capability: "metadataRead" },
		});
	});

	test("history is absent without historyRead and each method uses that capability", async () => {
		const undeclaredHost = makeHost(scope, { apiVersion: 2, capabilities: ["storage"] });
		expect(undeclaredHost.history).toBeUndefined();

		scope.declareCapability("historyRead");
		const historyHost = makeHost(scope, { apiVersion: 2, capabilities: ["storage", "historyRead"] });
		const history = historyHost.history;
		if (!history) throw new Error("history capability was not created");

		const requestContext = {
			pluginId: "org.reelvault.hosted",
			user: { id: "user-1", role: "user" },
			profileId: "profile-1",
			isPublic: false,
		};
		expect(await runWithPluginRequestContext(requestContext, () => history.read({ profileId: "profile-1" }))).toEqual([]);
		expect(await runWithPluginRequestContext(requestContext, () => history.stats({ profileId: "profile-1" }))).toMatchObject({
			totalWatchTime: 0,
			completedCount: 0,
			topMetadataIds: [],
			topGenres: [],
		});
		expect(scope.used).toEqual(["historyRead", "historyRead"]);
	});
});

describe("plugin operation host capability", () => {
	useHostFixtures();
	const operationPluginId = "org.reelvault.operations";

	afterEach(() => pluginOperationBus.offPlugin(operationPluginId));

	test("operation registrations pass the operation capability gate and reach the scope", () => {
		scope.declareCapability("searchHooks");
		const declaredHost = makeHost(scope);

		declaredHost.operations.before("search.query", () => undefined);
		declaredHost.operations.after("search.query", () => undefined);
		declaredHost.operations.around("search.query", async (_input, next) => await next());

		expect(scope.operations).toEqual([
			{ pluginId: "org.reelvault.hosted", id: "search.query", phase: "before" },
			{ pluginId: "org.reelvault.hosted", id: "search.query", phase: "after" },
			{ pluginId: "org.reelvault.hosted", id: "search.query", phase: "around" },
		]);
		expect(scope.used).toEqual(["searchHooks", "searchHooks", "searchHooks"]);
	});

	test("discoveryHooks gates recommendation and trending registrations", () => {
		const realScope = new PluginScope();
		realScope.bindPluginId(operationPluginId);
		realScope.setDeclaredCapabilities([]);
		const scopedHost = createPluginHost(operationPluginId, pluginLogger, {}, realScope, { apiVersion: 2, capabilities: [] });

		expect(() => scopedHost.operations.before("recommendations.rank", () => undefined)).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.capability_undeclared", params: { capability: "discoveryHooks" } }),
		);

		realScope.setDeclaredCapabilities(["discoveryHooks"]);
		scopedHost.operations.before("recommendations.rank", (input) => input);
		scopedHost.operations.after("trending.rank", () => undefined);
		expect(pluginOperationBus.hasPhase("recommendations.rank", "before")).toBe(true);
		expect(pluginOperationBus.hasPhase("trending.rank", "after")).toBe(true);
	});

	test("a scope without the capability refuses registration and cleanup removes registered handlers", async () => {
		const realScope = new PluginScope();
		realScope.bindPluginId(operationPluginId);
		realScope.setDeclaredCapabilities([]);
		const scopedHost = createPluginHost(operationPluginId, pluginLogger, {}, realScope, { apiVersion: 2, capabilities: [] });

		expect(() => scopedHost.operations.before("search.query", () => undefined)).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.capability_undeclared" }),
		);

		realScope.setDeclaredCapabilities(["searchHooks"]);
		scopedHost.operations.before("search.query", (input) => ({ ...input, q: `${input.q} scoped` }));
		expect(pluginOperationBus.hasPhase("search.query", "before")).toBe(true);

		const queries: string[] = [];
		await pluginOperationBus.run("search.query", { q: "matrix" }, (input) => {
			queries.push(input.q);

			return Promise.resolve({ data: [], page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false });
		});
		expect(queries).toEqual(["matrix scoped"]);

		await realScope.cleanup();
		expect(pluginOperationBus.has("search.query")).toBe(false);
	});
});

describe("plugin write host capabilities", () => {
	useHostFixtures();

	test("write slots are absent when the manifest does not declare them", () => {
		const undeclaredHost = makeHost(scope, { apiVersion: 2, capabilities: [] });
		expect(Object.keys(undeclaredHost.metadataWrite ?? {})).toEqual([]);
		expect(Object.keys(undeclaredHost.mediaWrite ?? {})).toEqual([]);
	});

	test("declared write capabilities expose their host methods", () => {
		scope.declareCapability("metadataWrite");
		scope.declareCapability("mediaWrite");
		const writeHost = makeHost(scope, { apiVersion: 2, capabilities: ["metadataWrite", "mediaWrite"] });

		expect(Object.keys(writeHost.metadataWrite ?? {})).toEqual(["update", "setUserRating", "setTags", "setWatched"]);
		expect(Object.keys(writeHost.mediaWrite ?? {})).toEqual(["move", "rename", "delete"]);
	});

	test("disabling a plugin unregisters its write slots", async () => {
		scope.declareCapability("metadataWrite");
		scope.declareCapability("mediaWrite");
		const writeHost = makeHost(scope, { apiVersion: 2, capabilities: ["metadataWrite", "mediaWrite"] });
		pluginWriteBus.offPlugin("org.reelvault.hosted");

		await expect(writeHost.metadataWrite?.setTags("meta-1", ["tag"])).rejects.toMatchObject({
			code: "plugin.write_unavailable",
		});
		await expect(writeHost.mediaWrite?.rename("file-1", "renamed.mkv")).rejects.toMatchObject({
			code: "plugin.write_unavailable",
		});
	});
});

describe("plugin auth provider host capability", () => {
	useHostFixtures();

	afterEach(() => pluginAuthProviderBus.offPlugin("org.reelvault.hosted"));

	test("the auth slot is absent when the manifest does not declare authProvider", () => {
		const undeclaredHost = makeHost(scope, { apiVersion: 2, capabilities: [] });
		expect(undeclaredHost.authProviders).toBeUndefined();
		expect(pluginAuthProviderBus.list()).toEqual([]);
	});

	test("a declared slot registers a provider under the plugin id after gating the capability", async () => {
		scope.declareCapability("authProvider");
		const declaredHost = makeHost(scope, { apiVersion: 2, capabilities: ["authProvider"] });

		await declaredHost.authProviders?.register({
			id: "ldap",
			displayName: "Company LDAP",
			authenticate: async () => ({ externalId: "ext-1" }),
		});

		expect(pluginAuthProviderBus.get("ldap")?.pluginId).toBe("org.reelvault.hosted");
		expect(scope.used).toEqual(["authProvider"]);
	});
});

describe("plugin playback host capability", () => {
	useHostFixtures();

	test("the playback slot is absent when the plugin does not declare playbackAuthorize", () => {
		const undeclaredHost = makeHost(scope, { apiVersion: 2, capabilities: [] });
		expect(undeclaredHost.playback).toBeUndefined();
		expect(scope.playbackAuthorizations).toEqual([]);
	});

	test("the declared playback slot defaults to allow and is registered for its plugin", async () => {
		scope.declarePlaybackCapability();
		authorizedHost = makeHost(scope, { apiVersion: 2, capabilities: ["playbackAuthorize"] });
		const context = { sessionId: "s1", mediaFileId: "file-1", profileId: "profile-1", userId: "user-1" };

		await expect(authorizedHost.playback?.authorize(context)).resolves.toEqual({ allowed: true });
		const registration = scope.playbackAuthorizations[0];
		if (!registration) throw new Error("playback authorization was not registered");
		expect(registration.pluginId).toBe("org.reelvault.hosted");
		expect(await registration.authorization.authorize(context)).toEqual({ allowed: true });
	});

	test("a plugin that replaces authorize after setup decides the next session", async () => {
		const realScope = new PluginScope();
		realScope.bindPluginId("org.reelvault.hosted");
		realScope.setDeclaredCapabilities(["playbackAuthorize"]);
		const playbackHost = createPluginHost("org.reelvault.hosted", pluginLogger, {}, realScope, {
			apiVersion: 2,
			capabilities: ["playbackAuthorize"],
		});
		const playback = playbackHost.playback;
		if (!playback) throw new Error("playback capability was not created");

		playback.authorize = () => Promise.resolve({ allowed: false, code: "after_curfew" });

		await expect(
			pluginPlaybackBus.authorize({ sessionId: "s1", mediaFileId: "file-1", profileId: "profile-1", userId: "user-1" }),
		).rejects.toMatchObject({
			category: "forbidden",
			code: "stream.plugin_denied",
			params: { pluginId: "org.reelvault.hosted", reason: "after_curfew" },
		});
	});

	test("a replaced authorizer still passes the capability gate", async () => {
		scope.declarePlaybackCapability();
		const playbackHost = makeHost(scope);
		const playback = playbackHost.playback;
		if (!playback) throw new Error("playback capability was not created");
		playback.authorize = () => Promise.resolve({ allowed: true });

		await expect(
			pluginPlaybackBus.authorize({ sessionId: "s1", mediaFileId: "file-1", profileId: "profile-1", userId: "user-1" }),
		).resolves.toBeUndefined();
		expect(scope.used).toEqual(["playbackAuthorize"]);
	});

	test("the untouched default delegate returns one shared frozen allow", () => {
		scope.declarePlaybackCapability();
		makeHost(scope);
		const registration = scope.playbackAuthorizations[0];
		if (!registration) throw new Error("playback authorization was not registered");
		const context = { sessionId: "s1", mediaFileId: "file-1", profileId: "profile-1", userId: "user-1" };

		const first = registration.authorization.authorize(context);
		const second = registration.authorization.authorize(context);

		expect(first).toEqual({ allowed: true });
		expect(second).toBe(first);
		expect(first instanceof Promise).toBe(false);
		expect(Object.isFrozen(first)).toBe(true);
		expect(scope.used).toEqual(["playbackAuthorize", "playbackAuthorize"]);
	});

	test("the untouched default authorizer allows a session with a single capability check", async () => {
		scope.declarePlaybackCapability();
		makeHost(scope);
		const context = { sessionId: "s1", mediaFileId: "file-1", profileId: "profile-1", userId: "user-1" };

		await expect(pluginPlaybackBus.authorize(context)).resolves.toBeUndefined();
		expect(scope.used).toEqual(["playbackAuthorize"]);
	});

	test("playback terminate delegates to the streaming manager and reports whether a session closed", async () => {
		scope.declarePlaybackCapability();
		authorizedHost = makeHost(scope);
		const releaseStub = stubMethod(streamingManager, "releaseSession", (sessionId: string) =>
			Promise.resolve(sessionId === "s1" ? "released" : "unknown"),
		);
		activeStubs.push(releaseStub);

		await expect(authorizedHost.playback?.terminate("s1", "policy-stop")).resolves.toBe(true);
		await expect(authorizedHost.playback?.terminate("missing")).resolves.toBe(false);

		expect(releaseStub.calls).toEqual([
			["s1", "policy-stop"],
			["missing", "plugin-terminate"],
		]);
		expect(scope.used).toEqual(["playbackAuthorize", "playbackAuthorize"]);
	});
});

describe("partial capability grants", () => {
	useHostFixtures();

	const declaredCapabilities: PluginCapabilityName[] = [
		"storage",
		"mediaWrite",
		"metadataWrite",
		"historyRead",
		"authProvider",
		"playbackAuthorize",
	];

	function makeGrantedHost(granted: readonly PluginCapabilityName[]): PluginHost {
		const realScope = new PluginScope();
		realScope.bindPluginId("org.reelvault.hosted");
		realScope.setDeclaredCapabilities(declaredCapabilities);
		realScope.setGrant(granted, false);

		return createPluginHost("org.reelvault.hosted", pluginLogger, {}, realScope, {
			apiVersion: 2,
			capabilities: declaredCapabilities,
		});
	}

	test("a declared slot omitted from the grant refuses its methods with capability_not_granted", async () => {
		const partialHost = makeGrantedHost(["storage"]);

		const mediaWrite = partialHost.mediaWrite;
		if (!mediaWrite) throw new Error("mediaWrite slot is missing");
		await expect(mediaWrite.move("file-1", "/target")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.capability_not_granted",
			params: { capability: "mediaWrite" },
		});

		const metadataWrite = partialHost.metadataWrite;
		if (!metadataWrite) throw new Error("metadataWrite slot is missing");
		await expect(metadataWrite.setTags("meta-1", ["tag"])).rejects.toMatchObject({
			category: "validation",
			code: "plugin.capability_not_granted",
			params: { capability: "metadataWrite" },
		});

		const history = partialHost.history;
		if (!history) throw new Error("history slot is missing");
		await expect(history.read({ profileId: "profile-1" })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.capability_not_granted",
			params: { capability: "historyRead" },
		});

		const authProviders = partialHost.authProviders;
		if (!authProviders) throw new Error("authProviders slot is missing");
		expect(() => authProviders.register({ id: "ldap", displayName: "LDAP", authenticate: async () => null })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.capability_not_granted",
				params: { capability: "authProvider" },
			}),
		);

		const playback = partialHost.playback;
		if (!playback) throw new Error("playback slot is missing");
		const context = { sessionId: "s1", mediaFileId: "file-1", profileId: "profile-1", userId: "user-1" };
		expect(() => playback.authorize(context)).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.capability_not_granted",
				params: { capability: "playbackAuthorize" },
			}),
		);
		expect(() => playback.terminate("s1")).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.capability_not_granted",
				params: { capability: "playbackAuthorize" },
			}),
		);

		expect(() => pluginWriteBus.assertActive("org.reelvault.hosted", "mediaWrite")).toThrow(
			expect.objectContaining({ category: "forbidden", code: "plugin.write_unavailable" }),
		);
		expect(() => pluginWriteBus.assertActive("org.reelvault.hosted", "metadataWrite")).toThrow(
			expect.objectContaining({ category: "forbidden", code: "plugin.write_unavailable" }),
		);
		await expect(pluginPlaybackBus.authorize(context)).resolves.toBeUndefined();
	});

	test("granted capabilities remain usable when the grant is a subset of the manifest", async () => {
		const partialHost = makeGrantedHost(["storage", "playbackAuthorize"]);

		await partialHost.storage.set("settings", { theme: "dark" });
		await expect(partialHost.storage.get("settings")).resolves.toEqual({ theme: "dark" });

		const playback = partialHost.playback;
		if (!playback) throw new Error("playback slot is missing");
		await expect(playback.authorize({ sessionId: "s1", mediaFileId: "file-1", profileId: "profile-1", userId: "user-1" })).resolves.toEqual(
			{ allowed: true },
		);
	});
});

describe("plugin service host capability", () => {
	useHostFixtures();

	afterEach(() => pluginServicesBus.offPlugin("org.reelvault.hosted"));

	test("service methods require the pluginService capability", () => {
		const realScope = new PluginScope();
		realScope.bindPluginId("org.reelvault.hosted");
		realScope.setDeclaredCapabilities([]);
		const gated = createPluginHost("org.reelvault.hosted", pluginLogger, {}, realScope, { apiVersion: 2, capabilities: [] });

		expect(() => gated.services.provide({ id: "org.example.store", version: "1.0.0" }, {})).toThrow(
			expect.objectContaining({ code: "plugin.capability_undeclared" }),
		);
		expect(() => gated.services.get("org.example.store")).toThrow(expect.objectContaining({ code: "plugin.capability_undeclared" }));
		expect(() => gated.services.require("org.example.store")).toThrow(expect.objectContaining({ code: "plugin.capability_undeclared" }));
		expect(() => gated.services.list()).toThrow(expect.objectContaining({ code: "plugin.capability_undeclared" }));
		expect(pluginServicesBus.list()).toEqual([]);
	});

	test("a declared capability publishes opaque services and offPlugin fails consumers closed", () => {
		scope.declareCapability("pluginService");
		const implementation = { getValue: () => 7 };
		host.services.provide({ id: "org.example.store", version: "1.2.0" }, implementation);

		expect(host.services.require("org.example.store", "^1.0.0")).toBe(implementation);
		expect(host.services.list()).toEqual([{ id: "org.example.store", version: "1.2.0", pluginId: "org.reelvault.hosted" }]);
		expect(scope.used.every((capability) => capability === "pluginService")).toBe(true);

		pluginServicesBus.offPlugin("org.reelvault.hosted");
		expect(() => host.services.require("org.example.store")).toThrow(expect.objectContaining({ code: "plugin.service_missing" }));
		expect(host.services.get("org.example.store")).toBeUndefined();
	});
});

describe("plugin host capability lifetime", () => {
	test("a host retained after cleanup refuses storage with a disposed-scope error", async () => {
		const realScope = new PluginScope();
		realScope.bindPluginId("org.reelvault.hosted");
		realScope.setDeclaredCapabilities(["storage"]);
		const hosted = createPluginHost("org.reelvault.hosted", pluginLogger, {}, realScope, { apiVersion: 2, capabilities: ["storage"] });
		const retainedStorage = hosted.storage;

		await retainedStorage.set("settings", { theme: "dark" });
		await expect(retainedStorage.get("settings")).resolves.toEqual({ theme: "dark" });

		await realScope.cleanup();

		await expect(retainedStorage.set("settings", { theme: "light" })).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.scope_disposed",
		});
	});
});

const CAPABILITY_BY_METHOD: Readonly<Record<string, PluginCapabilityName>> = {
	"media.get": "mediaRead",
	"media.getRevision": "mediaRead",
	"media.listEpisodeFilesBySeason": "mediaRead",
	"media.listAllMediaFiles": "mediaRead",
	"media.registerAnalyzer": "mediaAnalyzer",
	"mediaWrite.move": "mediaWrite",
	"mediaWrite.rename": "mediaWrite",
	"mediaWrite.delete": "mediaWrite",
	"metadata.get": "metadataRead",
	"metadata.list": "metadataRead",
	"metadata.findByExternalId": "metadataRead",
	"metadata.findManyByExternalIds": "metadataRead",
	"metadataWrite.update": "metadataWrite",
	"metadataWrite.setUserRating": "metadataWrite",
	"metadataWrite.setTags": "metadataWrite",
	"metadataWrite.setWatched": "metadataWrite",
	"history.read": "historyRead",
	"history.stats": "historyRead",
	"artifacts.list": "artifactsRead",
	"artifacts.write": "artifactsWrite",
	"artifacts.deleteByKind": "artifactsWrite",
	"ffmpeg.runAnalyse": "ffmpegRun",
	"ffmpeg.extractFrame": "ffmpegRun",
	"ffmpeg.extractSprite": "ffmpegRun",
	"providers.register": "metadataProvider",
	"providers.list": "providerAccess",
	"providers.search": "providerAccess",
	"providers.getDetails": "providerAccess",
	"providers.getSeasonDetails": "providerAccess",
	"providers.resolveDetails": "providerAccess",
	"providers.discover": "providerAccess",
	"providers.getGenres": "providerAccess",
	"subtitles.register": "subtitleProvider",
	"jobs.register": "jobs",
	"jobs.enqueue": "jobs",
	"jobs.enqueueMany": "jobs",
	"tasks.register": "jobs",
	"routes.register": "httpRoute",
	"storage.get": "storage",
	"storage.set": "storage",
	"storage.update": "storage",
	"storage.delete": "storage",
	"storage.putBlob": "storage",
	"storage.getBlob": "storage",
	"storage.deleteBlob": "storage",
	"storage.list": "storage",
	"http.fetch": "httpFetch",
	"markers.list": "markers",
	"markers.set": "markers",
	"markers.clear": "markers",
	"events.on": "eventHandler",
	"profilePolicies.defineRule": "profilePolicy",
	"profilePolicies.getForProfile": "profilePolicy",
	"hooks.beforeArtifactCreate": "eventHandler",
	"hooks.beforeMediaRecognition": "eventHandler",
	"hooks.beforeMetadataSave": "eventHandler",
	"hooks.beforeUserRegister": "eventHandler",
	"hooks.beforeUserLogin": "eventHandler",
	"hooks.beforeUserDelete": "eventHandler",
	"hooks.beforeUserCreate": "eventHandler",
	"hooks.beforeProfileCreate": "eventHandler",
	"hooks.beforeStreamInit": "eventHandler",
	"hooks.beforeSeek": "eventHandler",
	"hooks.beforeDownloadQueue": "eventHandler",
	"hooks.beforeNotificationCreate": "eventHandler",
	"hooks.beforeLibraryCreate": "eventHandler",
	"hooks.beforeSettingsUpdate": "eventHandler",
	"operations.before": "searchHooks",
	"operations.after": "searchHooks",
	"operations.around": "searchHooks",
	"access.register": "accessPolicy",
	"authProviders.register": "authProvider",
	"playback.authorize": "playbackAuthorize",
	"playback.terminate": "playbackAuthorize",
	"notifications.create": "notification",
	"notifications.createForAdmins": "notification",
	"notificationChannels.register": "notificationChannel",
	"realtime.broadcast": "eventHandler",
	"realtime.sendToUser": "eventHandler",
	"realtime.sendToProfile": "eventHandler",
	"realtime.sendToSession": "eventHandler",
	"realtime.rooms.open": "realtimeRooms",
	"realtime.rooms.get": "realtimeRooms",
	"realtime.rooms.list": "realtimeRooms",
	"services.provide": "pluginService",
	"services.get": "pluginService",
	"services.require": "pluginService",
	"services.list": "pluginService",
};

const SKIPPED_KEYS = new Set(["logger", "config", "capabilities", "apiVersion"]);

function collectMethodPaths(value: unknown, prefix = "", paths: string[] = []): string[] {
	if (typeof value !== "object" || value === null) return paths;
	for (const key of Object.keys(value)) {
		if (prefix === "" && SKIPPED_KEYS.has(key)) continue;
		const child = Reflect.get(value, key) as unknown;
		const path = prefix === "" ? key : `${prefix}.${key}`;
		if (typeof child === "function") paths.push(path);
		else if (typeof child === "object" && child !== null && !Array.isArray(child)) collectMethodPaths(child, path, paths);
	}

	return paths;
}

function callMethod(root: PluginHost, path: string): unknown {
	const parts = path.split(".");
	let target: unknown = root;
	for (const part of parts.slice(0, -1)) target = Reflect.get(target as object, part);
	const method = Reflect.get(target as object, parts.at(-1) ?? "") as (...args: unknown[]) => unknown;
	const handler = () => undefined;
	const args = path.startsWith("operations.") ? ["search.query", handler] : [handler, handler, handler];

	return method.apply(target, args);
}

describe("host surface capability coverage", () => {
	test("every host method is registered in the capability table", async () => {
		const realScope = new PluginScope();
		realScope.bindPluginId("org.reelvault.coverage");
		realScope.setDeclaredCapabilities([]);
		const coverageHost = createPluginHost("org.reelvault.coverage", pluginLogger, {}, realScope, {
			apiVersion: 2,
			capabilities: [...PLUGIN_CAPABILITIES],
		});
		try {
			const discovered = collectMethodPaths(coverageHost).toSorted();
			expect(discovered).toEqual(Object.keys(CAPABILITY_BY_METHOD).toSorted());
		} finally {
			await realScope.cleanup();
		}
	});

	test.each(Object.entries(CAPABILITY_BY_METHOD))("%s is gated by %s when the plugin declares nothing", async (path, capability) => {
		const realScope = new PluginScope();
		realScope.bindPluginId("org.reelvault.coverage");
		realScope.setDeclaredCapabilities([]);
		const coverageHost = createPluginHost("org.reelvault.coverage", pluginLogger, {}, realScope, {
			apiVersion: 2,
			capabilities: [...PLUGIN_CAPABILITIES],
		});
		try {
			let caught: unknown;
			try {
				await callMethod(coverageHost, path);
			} catch (error) {
				caught = error;
			}

			expect(caught).toMatchObject({
				category: "validation",
				code: "plugin.capability_undeclared",
				params: { capability },
			});
		} finally {
			await realScope.cleanup();
		}
	});
});
