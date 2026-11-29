import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PlaybackArtifactWrite } from "@reelvault/sdk/common";
import type {
	MediaAnalyzer,
	MetadataProvider,
	PluginAccessPolicy,
	PluginCapabilityName,
	PluginEventName,
	PluginHost,
	PluginHttpRoute,
	PluginJobDefinition,
	PluginJobHandle,
	PluginNotificationChannel,
	PluginPlaybackAuthorization,
	PluginScheduledTaskDefinition,
	SubtitleProvider,
} from "@reelvault/sdk/plugin";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { dispatchNotificationToChannels, registerNotificationChannel } from "@/plugins/runtime/notification-channel.registry";
import { pluginAuthProviderBus } from "@/system/extensions/plugin.auth-providers";
import type { PluginHookName } from "@/system/extensions/plugin.hooks";
import { pluginWriteBus } from "@/system/extensions/plugin.write";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { createProvider, createSubtitleProvider } from "../../../../tests/helpers/plugin-entities.fixture";
import { insertUsers, selectNotifications } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import type { PluginEventHandlerErased, PluginScopeApi } from "./plugin.scope";
import { createPluginHost } from "./plugin-host.factory";

// Media, metadata, artifacts and notifications run against the migrated test database, so
// each capability reads or writes real rows. Stubbed: the realtime broadcast, which leaves
// the process (its payload is the assertion). The scope is a recorder of capability use:
// the gating of each capability is what these tests check.
const db = useTestDatabase();

class ScopeSpy implements PluginScopeApi {
	private readonly channelUnregisters: Array<() => void> = [];
	private readonly capabilities = new Set<PluginCapabilityName>();
	readonly playbackAuthorizations: Array<{ pluginId: string; authorization: PluginPlaybackAuthorization }> = [];

	declarePlaybackCapability(): void {
		this.capabilities.add("playbackAuthorize");
	}

	declareCapability(name: PluginCapabilityName): void {
		this.capabilities.add(name);
	}

	hasCapability(name: PluginCapabilityName): boolean {
		return this.capabilities.has(name);
	}

	registerPlaybackAuthorization(pluginId: string, authorization: PluginPlaybackAuthorization): void {
		this.playbackAuthorizations.push({ pluginId, authorization });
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

	addJob(definition: PluginJobDefinition): void {
		this.jobs.push(definition);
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

function makeHost(scope: ScopeSpy): PluginHost {
	return createPluginHost("org.reelvault.hosted", pluginLogger, {}, scope);
}

let activeStubs: Array<{ restore(): void }> = [];
let broadcastStub: { calls: unknown[][]; restore(): void };
let sendToUserStub: MethodStub;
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
		sendToProfileStub = stubMethod(realtimeService, "sendToProfile", () => undefined);
		sendToSessionStub = stubMethod(realtimeService, "sendToSession", () => undefined);
		activeStubs.push(broadcastStub, sendToUserStub, sendToProfileStub, sendToSessionStub);

		scope = new ScopeSpy();
		host = makeHost(scope);
		authorizedHost = host;
	});

	afterEach(() => {
		scope.cleanupNotificationChannels();
		pluginWriteBus.offPlugin("org.reelvault.hosted");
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
		await host.tasks.register({ id: "t", name: "t", description: "t", defaultTriggers: [], run: async () => undefined });
		await host.routes.register({ method: "GET", path: "/p", handler: async () => ({ body: null }) });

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

	test("http fetch is capability-gated before the guarded fetch rejects a non-http URL", async () => {
		await expect(host.http.fetch("ftp://example.invalid/file")).rejects.toMatchObject({
			category: "validation",
			code: "download.unsupported_protocol",
		});
		expect(scope.used).toEqual(["httpFetch"]);
	});
});

describe("plugin write host capabilities", () => {
	useHostFixtures();

	test("write slots are absent when the manifest does not declare them", () => {
		expect(Object.keys(host.metadataWrite ?? {})).toEqual([]);
		expect(Object.keys(host.mediaWrite ?? {})).toEqual([]);
	});

	test("declared write capabilities expose their host methods", () => {
		scope.declareCapability("metadataWrite");
		scope.declareCapability("mediaWrite");
		const writeHost = makeHost(scope);

		expect(Object.keys(writeHost.metadataWrite ?? {})).toEqual(["update", "setUserRating", "setTags", "setWatched"]);
		expect(Object.keys(writeHost.mediaWrite ?? {})).toEqual(["move", "rename", "delete"]);
	});

	test("disabling a plugin unregisters its write slots", async () => {
		scope.declareCapability("metadataWrite");
		scope.declareCapability("mediaWrite");
		const writeHost = makeHost(scope);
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
		expect(host.authProviders).toBeUndefined();
		expect(pluginAuthProviderBus.list()).toEqual([]);
	});

	test("a declared slot registers a provider under the plugin id after gating the capability", async () => {
		scope.declareCapability("authProvider");
		const declaredHost = makeHost(scope);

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
		expect(host.playback).toBeUndefined();
		expect(scope.playbackAuthorizations).toEqual([]);
	});

	test("the declared playback slot defaults to allow and is registered for its plugin", async () => {
		scope.declarePlaybackCapability();
		authorizedHost = makeHost(scope);

		await expect(
			authorizedHost.playback?.authorize({ sessionId: "s1", mediaFileId: "file-1", profileId: "profile-1", userId: "user-1" }),
		).resolves.toEqual({ allowed: true });
		const registration = scope.playbackAuthorizations[0];
		expect(registration?.pluginId).toBe("org.reelvault.hosted");
		expect(registration?.authorization).toBe(authorizedHost.playback);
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
