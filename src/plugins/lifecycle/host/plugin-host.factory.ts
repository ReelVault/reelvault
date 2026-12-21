import {
	PLUGIN_OPERATION_CAPABILITIES,
	type PluginCapabilityName,
	type PluginEnqueueOptions,
	type PluginHost,
	type PluginJobBatchItem,
	type PluginJobBatchOptions,
	type PluginJobDefinition,
	type PluginJobRegistration,
	type PluginManifest,
	type PluginPlaybackAuthorization,
	type PluginPlaybackAuthorizationResult,
	type PluginScheduledTaskDefinition,
} from "@reelvault/sdk/plugin";

import { realtimeService } from "@/modules/realtime/realtime.service";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { pluginArtifactsService } from "@/plugins/capabilities/plugin.artifacts";
import { pluginBlobsService } from "@/plugins/capabilities/plugin.blobs";
import { pluginFfmpegService } from "@/plugins/capabilities/plugin.ffmpeg";
import { pluginHistoryService } from "@/plugins/capabilities/plugin.history";
import { fetchForPlugin } from "@/plugins/capabilities/plugin.http";
import { pluginMarkersService } from "@/plugins/capabilities/plugin.markers";
import { pluginMediaService } from "@/plugins/capabilities/plugin.media";
import { pluginMediaWriteService } from "@/plugins/capabilities/plugin.media-write";
import { pluginMetadataService } from "@/plugins/capabilities/plugin.metadata";
import { pluginMetadataWriteService } from "@/plugins/capabilities/plugin.metadata-write";
import { pluginProfilePoliciesService } from "@/plugins/capabilities/plugin.profile-policies";
import { pluginStorageService } from "@/plugins/capabilities/plugin.storage";
import { providerService } from "@/plugins/capabilities/provider.service";
import { createPluginRooms } from "@/plugins/runtime/plugin.rooms";
import { notificationsService } from "@/services/notifications/core/notifications.service";
import { pluginAuthProviderBus } from "@/system/extensions/plugin.auth-providers";
import { PLUGIN_HOOK_NAMES } from "@/system/extensions/plugin.hooks";
import type { ErasedPluginPlaybackAuthorization } from "@/system/extensions/plugin.playback";
import { buildServicesCapability } from "@/system/extensions/plugin.services";
import { pluginWriteBus } from "@/system/extensions/plugin.write";
import { pickDefined } from "@/utils/types/type.utils";

import type { PluginScopeApi } from "./plugin.scope";

/** Declares the capability, then runs the host action — the single gate every host method goes through. */
const withCapability = <T>(scope: PluginScopeApi, capability: PluginCapabilityName, run: () => T): T => {
	scope.useCapability(capability);

	return run();
};

/** Register-style host methods: declare the capability, add the entity, settle with a resolved promise. */
function registerCapability(scope: PluginScopeApi, capability: PluginCapabilityName, register: () => void): Promise<void> {
	return withCapability(scope, capability, () => {
		register();

		return Promise.resolve();
	});
}

function buildMediaCapability(scope: PluginScopeApi): PluginHost["media"] {
	return {
		get: async (mediaFileId) => withCapability(scope, "mediaRead", () => pluginMediaService.get(mediaFileId)),
		getRevision: async (mediaFileId) => withCapability(scope, "mediaRead", () => pluginMediaService.getRevision(mediaFileId)),
		listEpisodeFilesBySeason: async () => withCapability(scope, "mediaRead", () => pluginMediaService.listEpisodeFilesBySeason()),
		listAllMediaFiles: async (options) => withCapability(scope, "mediaRead", () => pluginMediaService.listAllMediaFiles(options)),
		registerAnalyzer: (analyzer) => registerCapability(scope, "mediaAnalyzer", () => scope.addAnalyzer(analyzer)),
	};
}

function buildMetadataCapability(scope: PluginScopeApi): PluginHost["metadata"] {
	return {
		get: async (metadataId) => withCapability(scope, "metadataRead", () => pluginMetadataService.get(metadataId)),
		list: async (options) => withCapability(scope, "metadataRead", () => pluginMetadataService.list(options)),
		findByExternalId: async (providerId, externalId, type) =>
			withCapability(scope, "metadataRead", () => pluginMetadataService.findByExternalId(providerId, externalId, type)),
		findManyByExternalIds: async (providerId, externalIds, type) =>
			withCapability(scope, "metadataRead", () => pluginMetadataService.findManyByExternalIds(providerId, externalIds, type)),
	};
}

/**
 * The optional `historyRead` slot. Every method needs an active plugin request
 * context: the host only reads the profile bound to that request and refuses
 * any other profile id, even when the plugin declares the capability.
 */
function buildHistoryCapability(
	pluginId: string,
	scope: PluginScopeApi,
	declaredCapabilities: readonly PluginCapabilityName[],
): PluginHost["history"] {
	if (!declaredCapabilities.includes("historyRead")) return undefined;

	return {
		read: async (options) => withCapability(scope, "historyRead", () => pluginHistoryService.read(pluginId, options)),
		stats: async (options) => withCapability(scope, "historyRead", () => pluginHistoryService.stats(pluginId, options)),
	};
}

function buildMetadataWriteCapability(
	pluginId: string,
	scope: PluginScopeApi,
	declaredCapabilities: readonly PluginCapabilityName[],
): PluginHost["metadataWrite"] {
	if (!declaredCapabilities.includes("metadataWrite")) return undefined;

	if (scope.hasCapability("metadataWrite")) pluginWriteBus.register(pluginId, ["metadataWrite"]);
	const gate = () =>
		withCapability(scope, "metadataWrite", () => {
			pluginWriteBus.assertActive(pluginId, "metadataWrite");
		});

	return {
		update: async (metadataId, patch) => {
			gate();

			return await pluginMetadataWriteService.update(pluginId, metadataId, patch);
		},
		setUserRating: async (update) => {
			gate();
			await pluginMetadataWriteService.setUserRating(pluginId, update);
		},
		setTags: async (metadataId, tags) => {
			gate();
			await pluginMetadataWriteService.setTags(pluginId, metadataId, tags);
		},
		setWatched: async (update) => {
			gate();
			await pluginMetadataWriteService.setWatched(pluginId, update);
		},
	};
}

function buildMediaWriteCapability(
	pluginId: string,
	scope: PluginScopeApi,
	declaredCapabilities: readonly PluginCapabilityName[],
): PluginHost["mediaWrite"] {
	if (!declaredCapabilities.includes("mediaWrite")) return undefined;

	if (scope.hasCapability("mediaWrite")) pluginWriteBus.register(pluginId, ["mediaWrite"]);
	const gate = () =>
		withCapability(scope, "mediaWrite", () => {
			pluginWriteBus.assertActive(pluginId, "mediaWrite");
		});

	return {
		move: async (mediaFileId, targetDirectory) => {
			gate();

			return await pluginMediaWriteService.move(pluginId, mediaFileId, targetDirectory);
		},
		rename: async (mediaFileId, fileName) => {
			gate();

			return await pluginMediaWriteService.rename(pluginId, mediaFileId, fileName);
		},
		delete: async (mediaFileId, options) => {
			gate();

			return await pluginMediaWriteService.delete(pluginId, mediaFileId, options);
		},
	};
}

function buildArtifactsCapability(pluginId: string, scope: PluginScopeApi): PluginHost["artifacts"] {
	return {
		list: async (mediaFileId) => withCapability(scope, "artifactsRead", () => pluginArtifactsService.list(mediaFileId)),
		write: async (artifact) => withCapability(scope, "artifactsWrite", () => pluginArtifactsService.write(pluginId, artifact)),
		deleteByKind: async (mediaFileId, kind) =>
			withCapability(scope, "artifactsWrite", () => pluginArtifactsService.deleteByMediaFileIdAndKind(mediaFileId, kind, pluginId)),
	};
}

function buildFfmpegCapability(scope: PluginScopeApi): PluginHost["ffmpeg"] {
	return {
		runAnalyse: async (args, options) => withCapability(scope, "ffmpegRun", () => pluginFfmpegService.runAnalyse(args, options)),
		extractFrame: async (request) => withCapability(scope, "ffmpegRun", () => pluginFfmpegService.extractFrame(request)),
		extractSprite: async (request) => withCapability(scope, "ffmpegRun", () => pluginFfmpegService.extractSprite(request)),
	};
}

function buildProvidersCapability(scope: PluginScopeApi): PluginHost["providers"] {
	return {
		register: (provider) => registerCapability(scope, "metadataProvider", () => scope.addProvider(provider)),
		list: () => withCapability(scope, "providerAccess", () => Promise.resolve(providerService.getAll())),
		search: async (request) => withCapability(scope, "providerAccess", () => providerService.searchProviders(request)),
		getDetails: async (providerId, type, externalId) =>
			withCapability(
				scope,
				"providerAccess",
				async () => (await providerService.fetchDetailsByProvider(providerId, type, externalId)) ?? null,
			),
		getSeasonDetails: async (providerId, externalId, seasonNumber) =>
			withCapability(scope, "providerAccess", () => providerService.fetchSeasonByProvider(providerId, externalId, seasonNumber)),
		resolveDetails: async (type, title, year) =>
			withCapability(scope, "providerAccess", () => providerService.resolveDetails(type, title, year)),
		discover: async (request) => withCapability(scope, "providerAccess", () => providerService.discover(request)),
		getGenres: async (type, providerId) => withCapability(scope, "providerAccess", () => providerService.getGenres(type, providerId)),
	};
}

function buildSubtitlesCapability(scope: PluginScopeApi): PluginHost["subtitles"] {
	return {
		register: (provider) => registerCapability(scope, "subtitleProvider", () => scope.addSubtitleProvider(provider)),
	};
}

function buildJobsCapability(pluginId: string, scope: PluginScopeApi): PluginHost["jobs"] {
	return {
		register: <TData = unknown, TResult = unknown>(
			definition: PluginJobDefinition<TData, TResult>,
		): Promise<PluginJobRegistration<TData>> =>
			withCapability(scope, "jobs", () => {
				const identity = scope.addJob(definition);

				return Promise.resolve({
					id: identity.id,
					name: identity.name,
					triggerIds: identity.triggerIds,
					enqueue: (data: TData, options?: PluginEnqueueOptions) =>
						withCapability(scope, "jobs", () => scope.enqueueJob(pluginId, identity.name, data, options)),
					enqueueMany: (items: ReadonlyArray<PluginJobBatchItem<TData>>, commonOptions?: PluginJobBatchOptions) =>
						withCapability(scope, "jobs", () => scope.enqueueJobs(pluginId, identity.name, items, commonOptions)),
				});
			}),
		enqueue: async (name, data, options) => withCapability(scope, "jobs", () => scope.enqueueJob(pluginId, name, data, options)),
		enqueueMany: async (name, items, commonOptions) =>
			withCapability(scope, "jobs", () => scope.enqueueJobs(pluginId, name, items, commonOptions)),
	};
}

function buildTasksCapability(scope: PluginScopeApi) {
	// Scheduled tasks execute arbitrary code on cron triggers — same trust level as job handlers.
	const register = (task: PluginScheduledTaskDefinition): Promise<void> =>
		registerCapability(scope, "jobs", () => scope.addScheduledTask(task));

	return { register };
}

function buildRoutesCapability(scope: PluginScopeApi): PluginHost["routes"] {
	return {
		// Anonymous routes are a separate, explicit grant: `httpRoute` alone never
		// allows a plugin to be reached without a session.
		register: (route) =>
			registerCapability(scope, route.access === "public" ? "httpPublicRoute" : "httpRoute", () => scope.addHttpRoute(route)),
	};
}

function buildStorageCapability(pluginId: string, scope: PluginScopeApi): PluginHost["storage"] {
	const maxBytes = () => scope.getQuotas()?.storageBytes;

	return {
		get: async (key) => withCapability(scope, "storage", () => pluginStorageService.get(pluginId, key)),
		set: async (key, value) => withCapability(scope, "storage", () => pluginStorageService.set(pluginId, key, value, maxBytes())),
		update: async (key, updater) => withCapability(scope, "storage", () => pluginStorageService.update(pluginId, key, updater, maxBytes())),
		delete: async (key) => withCapability(scope, "storage", () => pluginStorageService.delete(pluginId, key)),
		putBlob: async (key, content, options) =>
			withCapability(scope, "storage", () => pluginBlobsService.put(pluginId, key, content, options, maxBytes())),
		getBlob: async (key) => withCapability(scope, "storage", () => pluginBlobsService.get(pluginId, key)),
		deleteBlob: async (key) => withCapability(scope, "storage", () => pluginBlobsService.delete(pluginId, key)),
		list: async (prefix) => withCapability(scope, "storage", () => pluginStorageService.list(pluginId, prefix)),
	};
}

function buildHttpCapability(pluginId: string, scope: PluginScopeApi): PluginHost["http"] {
	return {
		fetch: async (input, init) => await fetchForPlugin(pluginId, scope, input, init),
	};
}

function buildMarkersCapability(pluginId: string, scope: PluginScopeApi): PluginHost["markers"] {
	return {
		list: async (mediaFileId) => withCapability(scope, "markers", () => pluginMarkersService.list(pluginId, mediaFileId)),
		set: async (mediaFileId, markers) =>
			withCapability(scope, "markers", () => pluginMarkersService.setMarkers(pluginId, mediaFileId, markers)),
		clear: async (mediaFileId) => withCapability(scope, "markers", () => pluginMarkersService.clearMarkers(pluginId, mediaFileId)),
	};
}

function buildEventsCapability(pluginId: string, scope: PluginScopeApi): PluginHost["events"] {
	return {
		on: (event, handler) => withCapability(scope, "eventHandler", () => scope.subscribe(pluginId, event, handler)),
	};
}

function buildProfilePoliciesCapability(pluginId: string, scope: PluginScopeApi): PluginHost["profilePolicies"] {
	return {
		defineRule: (rule) =>
			withCapability(scope, "profilePolicy", () => {
				const { key, unregister } = pluginProfilePoliciesService.defineRule(pluginId, rule);
				scope.trackPolicyRule(unregister);

				return key;
			}),
		getForProfile: async (profileId) => withCapability(scope, "profilePolicy", () => pluginProfilePoliciesService.getForProfile(profileId)),
	};
}

function buildHooksCapability(pluginId: string, scope: PluginScopeApi): PluginHost["hooks"] {
	return {
		beforeArtifactCreate: (handler) =>
			withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.artifactCreate, handler)),
		beforeMediaRecognition: (handler) =>
			withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.mediaRecognition, handler)),
		beforeMetadataSave: (handler) =>
			withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.metadataSave, handler)),
		beforeUserRegister: (handler) =>
			withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.userRegister, handler)),
		// Read-only: the plugin's return value is discarded, so only a rejection changes the outcome.
		beforeUserLogin: (handler) =>
			withCapability(scope, "eventHandler", () =>
				scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.userLogin, async ({ candidate }) => {
					await handler({ candidate });

					// The plugin's return value is discarded; the candidate passes through unchanged.
					return candidate;
				}),
			),
		// Read-only: a deletion can only be refused, never rewritten.
		beforeUserDelete: (handler) =>
			withCapability(scope, "eventHandler", () =>
				scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.userDelete, async ({ candidate }) => {
					await handler({ candidate });

					// The plugin's return value is discarded; the candidate passes through unchanged.
					return candidate;
				}),
			),
		beforeUserCreate: (handler) =>
			withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.userCreate, handler)),
		beforeProfileCreate: (handler) =>
			withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.profileCreate, handler)),
		beforeStreamInit: (handler) =>
			withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.streamInit, handler)),
		beforeSeek: (handler) => withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.seek, handler)),
		beforeDownloadQueue: (handler) =>
			withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.downloadQueue, handler)),
		beforeNotificationCreate: (handler) =>
			withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.notificationCreate, handler)),
		beforeLibraryCreate: (handler) =>
			withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.libraryCreate, handler)),
		beforeSettingsUpdate: (handler) =>
			withCapability(scope, "eventHandler", () => scope.subscribeHook(pluginId, PLUGIN_HOOK_NAMES.settingsUpdate, handler)),
	};
}

function buildAccessCapability(pluginId: string, scope: PluginScopeApi): PluginHost["access"] {
	return {
		register: (policy) => withCapability(scope, "accessPolicy", () => scope.subscribeAccessPolicy(pluginId, policy)),
	};
}

/** Each phase is gated by the capability the operation declares in the SDK. */
function buildOperationsCapability(pluginId: string, scope: PluginScopeApi): PluginHost["operations"] {
	return {
		before: (id, handler) =>
			withCapability(scope, PLUGIN_OPERATION_CAPABILITIES[id], () => scope.subscribeOperation({ pluginId, id, phase: "before", handler })),
		after: (id, handler) =>
			withCapability(scope, PLUGIN_OPERATION_CAPABILITIES[id], () => scope.subscribeOperation({ pluginId, id, phase: "after", handler })),
		around: (id, handler) =>
			withCapability(scope, PLUGIN_OPERATION_CAPABILITIES[id], () => scope.subscribeOperation({ pluginId, id, phase: "around", handler })),
	};
}

/**
 * The optional `authProvider` slot — high trust, requires explicit admin consent
 * through the manifest capability. A plugin registers an external identity source
 * during setup; the host validates its flows and claims, owns the session, and the
 * provider bus drops every registration when the plugin unloads.
 */
function buildAuthProvidersCapability(
	pluginId: string,
	scope: PluginScopeApi,
	declaredCapabilities: readonly PluginCapabilityName[],
): PluginHost["authProviders"] {
	if (!declaredCapabilities.includes("authProvider")) return undefined;

	return {
		register: (provider) =>
			registerCapability(scope, "authProvider", () => {
				pluginAuthProviderBus.register(pluginId, provider);
			}),
	};
}

/** Shared frozen allow for the untouched-default delegate path: one object, never mutated by the bus. */
const DEFAULT_PLAYBACK_ALLOW: PluginPlaybackAuthorizationResult = Object.freeze({ allowed: true });

/**
 * The optional `playbackAuthorize` slot. A plugin replaces `authorize` on this
 * object during setup to decide whether a session may start; `terminate` stays
 * host-owned so a plugin can end a running session through the streaming manager.
 *
 * The bus is handed `delegate`, never `playback`: the plugin owns the method on
 * `playback`, so the delegate reads whatever function the plugin installed at
 * call time and runs it through the capability gate. Registering `playback` itself
 * would let a replacement skip the gate, and a copy would ignore the replacement.
 */
function buildPlaybackCapability(
	pluginId: string,
	scope: PluginScopeApi,
	declaredCapabilities: readonly PluginCapabilityName[],
): PluginHost["playback"] {
	if (!declaredCapabilities.includes("playbackAuthorize")) return undefined;

	const defaultAuthorize: PluginPlaybackAuthorization["authorize"] = () =>
		withCapability(scope, "playbackAuthorize", () => Promise.resolve({ allowed: true }));

	const playback: PluginPlaybackAuthorization = {
		authorize: defaultAuthorize,
		terminate: (sessionId, reason) =>
			withCapability(scope, "playbackAuthorize", async () => {
				const outcome = await streamingManager.releaseSession(sessionId, reason ?? "plugin-terminate");

				return outcome !== "unknown";
			}),
	};

	if (scope.hasCapability("playbackAuthorize")) {
		const delegate: ErasedPluginPlaybackAuthorization = {
			authorize: (context) =>
				withCapability(scope, "playbackAuthorize", () => {
					// Untouched default: skip the slot gate and the promise; the delegate gate
					// above has already run, and the plain frozen result lets the bus skip
					// its timer race. A replaced authorizer keeps the full path below.
					if (playback.authorize === defaultAuthorize) return DEFAULT_PLAYBACK_ALLOW;

					return playback.authorize(context);
				}),
			terminate: (sessionId, reason) => playback.terminate(sessionId, reason),
		};
		scope.registerPlaybackAuthorization(pluginId, delegate);
	}

	return playback;
}

function buildNotificationsCapability(pluginId: string, scope: PluginScopeApi): PluginHost["notifications"] {
	return {
		create: async (notification) =>
			withCapability(scope, "notification", async () => {
				// Attribution + quota are host-enforced; the type stays plugin-authored for FE compatibility.
				await notificationsService.create(
					{
						userId: notification.userId,
						type: notification.type,
						title: notification.title,
						...pickDefined({
							profileId: notification.profileId,
							message: notification.message,
							data: notification.data,
							link: notification.link,
						}),
					},
					{ sourcePluginId: pluginId },
				);
			}),
		createForAdmins: async (notification) =>
			withCapability(scope, "notification", async () => {
				await notificationsService.createForAdministrators(
					{
						type: notification.type,
						title: notification.title,
						...pickDefined({
							message: notification.message,
							data: notification.data,
							link: notification.link,
						}),
					},
					{ sourcePluginId: pluginId },
				);
			}),
	};
}

function buildNotificationChannelsCapability(scope: PluginScopeApi): PluginHost["notificationChannels"] {
	return {
		register: (channel) => withCapability(scope, "notificationChannel", () => scope.registerNotificationChannelScope(channel)),
	};
}

function buildRealtimeCapability(pluginId: string, scope: PluginScopeApi): PluginHost["realtime"] {
	// The scope owns teardown: every room this plugin opens dies on unload.
	scope.trackRoomScope(pluginId);
	const rooms = createPluginRooms(pluginId, { gate: () => scope.useCapability("realtimeRooms") });

	return {
		broadcast: (type, payload) =>
			withCapability(scope, "eventHandler", () => realtimeService.broadcast(`plugin:${pluginId}:${type}`, payload)),
		sendToUser: (userId, type, payload) =>
			withCapability(scope, "eventHandler", () => realtimeService.sendToUser(userId, `plugin:${pluginId}:${type}`, payload)),
		sendToProfile: (profileId, type, payload) =>
			withCapability(scope, "eventHandler", () => realtimeService.sendToProfile(profileId, `plugin:${pluginId}:${type}`, payload)),
		sendToSession: (sessionId, type, payload) =>
			withCapability(scope, "eventHandler", () => realtimeService.sendToSession(sessionId, `plugin:${pluginId}:${type}`, payload)),
		rooms,
	};
}

/**
 * Builds the capability-scoped host object a plugin's setup() receives.
 * `manifest` carries the loaded manifest's contract facts: the host reports
 * the version the plugin was loaded under (an omitted `apiVersion` is the
 * first version) and exactly the capabilities the manifest declares.
 * Enforcement stays in the scope's declared/grant gates below, never in
 * this reported list.
 */
export function createPluginHost(
	pluginId: string,
	logger: PluginHost["logger"],
	config: PluginHost["config"],
	scope: PluginScopeApi,
	manifest: Pick<PluginManifest, "apiVersion" | "capabilities">,
): PluginHost {
	return {
		apiVersion: manifest.apiVersion ?? 1,
		capabilities: [...manifest.capabilities],
		logger,
		config,
		media: buildMediaCapability(scope),
		mediaWrite: buildMediaWriteCapability(pluginId, scope, manifest.capabilities),
		metadata: buildMetadataCapability(scope),
		metadataWrite: buildMetadataWriteCapability(pluginId, scope, manifest.capabilities),
		history: buildHistoryCapability(pluginId, scope, manifest.capabilities),
		artifacts: buildArtifactsCapability(pluginId, scope),
		ffmpeg: buildFfmpegCapability(scope),
		providers: buildProvidersCapability(scope),
		subtitles: buildSubtitlesCapability(scope),
		jobs: buildJobsCapability(pluginId, scope),
		tasks: buildTasksCapability(scope),
		routes: buildRoutesCapability(scope),
		storage: buildStorageCapability(pluginId, scope),
		http: buildHttpCapability(pluginId, scope),
		markers: buildMarkersCapability(pluginId, scope),
		events: buildEventsCapability(pluginId, scope),
		profilePolicies: buildProfilePoliciesCapability(pluginId, scope),
		hooks: buildHooksCapability(pluginId, scope),
		operations: buildOperationsCapability(pluginId, scope),
		access: buildAccessCapability(pluginId, scope),
		authProviders: buildAuthProvidersCapability(pluginId, scope, manifest.capabilities),
		playback: buildPlaybackCapability(pluginId, scope, manifest.capabilities),
		notifications: buildNotificationsCapability(pluginId, scope),
		notificationChannels: buildNotificationChannelsCapability(scope),
		realtime: buildRealtimeCapability(pluginId, scope),
		services: buildServicesCapability(pluginId, scope),
	};
}

export { buildServicesCapability };
