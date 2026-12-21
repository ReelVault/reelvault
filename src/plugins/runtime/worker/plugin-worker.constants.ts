import type { LogLevel } from "@reelvault/sdk/common/logger";
import type { PluginCapabilityName } from "@reelvault/sdk/plugin";

/**
 * Fixed limits and names of the worker-per-plugin bridge.
 *
 * The bridge carries only what the plugin contract already promises: host
 * calls, callbacks, log lines and byte streams. These constants bound the
 * parts that could otherwise wait forever or grow without a limit.
 */

/**
 * Deadline for one bridged host call. A host capability that never settles
 * must not wedge the plugin's worker forever; the call is failed and the
 * plugin keeps running, exactly like a slow host call in process.
 */
export const PLUGIN_WORKER_CALL_TIMEOUT_MS = 30_000;

/**
 * How deep the host surface description walks. The host is root -> slot ->
 * method (events.on, playback.authorize); a deeper nesting is carried as a
 * plain value instead of being proxied.
 */
export const PLUGIN_WORKER_HOST_MAX_DEPTH = 4;

/** The hook registrations the bridge carries; every one is a void registration. */
const PLUGIN_WORKER_HOOK_SURFACES = [
	"hooks.beforeArtifactCreate",
	"hooks.beforeMediaRecognition",
	"hooks.beforeMetadataSave",
	"hooks.beforeUserRegister",
	"hooks.beforeUserLogin",
	"hooks.beforeUserCreate",
	"hooks.beforeUserDelete",
	"hooks.beforeProfileCreate",
	"hooks.beforeStreamInit",
	"hooks.beforeSeek",
	"hooks.beforeDownloadQueue",
	"hooks.beforeNotificationCreate",
	"hooks.beforeLibraryCreate",
	"hooks.beforeSettingsUpdate",
] as const;

/** The operation registrations the bridge carries; every one is a void registration. */
const PLUGIN_WORKER_OPERATION_SURFACES = ["operations.before", "operations.after", "operations.around"] as const;

/**
 * Host surfaces the worker bridge carries today: the data reads/writes of
 * slice 1 (media, metadata, artifacts, storage, markers, http, ffmpeg) and the
 * extension points of slice 2 (events, hooks, operations). Everything else is
 * refused by the worker proxy - a Promise where the SDK promises a plain value
 * or a void registration would be silently wrong - until its slice is bridged.
 */
export const PLUGIN_WORKER_SUPPORTED_HOST_SURFACES: ReadonlySet<string> = new Set([
	"events.on",
	...PLUGIN_WORKER_HOOK_SURFACES,
	...PLUGIN_WORKER_OPERATION_SURFACES,
	"media.get",
	"media.getRevision",
	"media.listEpisodeFilesBySeason",
	"media.listAllMediaFiles",
	"media.registerAnalyzer",
	"metadata.get",
	"metadata.list",
	"metadata.findByExternalId",
	"metadata.findManyByExternalIds",
	"artifacts.list",
	"artifacts.write",
	"artifacts.deleteByKind",
	"history.read",
	"history.stats",
	"storage.get",
	"storage.set",
	"storage.update",
	"storage.delete",
	"storage.list",
	"storage.putBlob",
	"storage.getBlob",
	"storage.deleteBlob",
	"markers.list",
	"markers.set",
	"markers.clear",
	"http.fetch",
	"ffmpeg.runAnalyse",
	"ffmpeg.extractFrame",
	"ffmpeg.extractSprite",
]);

/**
 * Capabilities whose host methods the bridge can serve. Worker isolation is
 * refused for a plugin that declares anything else, instead of loading it and
 * failing on its first unsupported call.
 */
export const PLUGIN_WORKER_SUPPORTED_CAPABILITIES: ReadonlySet<PluginCapabilityName> = new Set([
	"eventHandler",
	"mediaRead",
	"mediaAnalyzer",
	"metadataRead",
	"artifactsRead",
	"artifactsWrite",
	"historyRead",
	"storage",
	"markers",
	"httpFetch",
	"ffmpegRun",
	"searchHooks",
	"discoveryHooks",
]);

/**
 * Host methods whose SDK signature is `void`: the plugin registers something
 * and never awaits an answer. The adapter holds them until setup resolves
 * (the setup barrier), so a registration made in setup can never run before
 * setup returns and no handler is re-entered mid-setup.
 */
export const PLUGIN_WORKER_SYNC_HOST_SURFACES: ReadonlySet<string> = new Set([
	"events.on",
	...PLUGIN_WORKER_HOOK_SURFACES,
	...PLUGIN_WORKER_OPERATION_SURFACES,
]);

/**
 * Host methods that receive a function the host keeps after the call settles
 * (a registered analyzer's `analyze`/`dispose`). Unlike a call-scoped updater,
 * these callbacks must stay resolvable for as long as the registration lives,
 * so they are never released with the call.
 */
export const PLUGIN_WORKER_RETAINED_CALLBACK_SURFACES: ReadonlySet<string> = new Set(["media.registerAnalyzer"]);

/** The worker's name in thread listings and crash reports. */
export const PLUGIN_WORKER_THREAD_PREFIX = "plugin:";

/** Every level a logger can emit, least to most severe; the handshake filters it by the host logger's gate. */
export const PLUGIN_WORKER_LOG_LEVELS: readonly LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];

/**
 * Log lines per crossed message. One postMessage (structured clone included)
 * costs far more than one line, so lines are collected and sent in batches.
 */
export const PLUGIN_WORKER_LOG_BATCH_SIZE = 100;

/**
 * Aborted callback ids kept to refuse host calls that were already in flight
 * when the abort was sent. It covers one ordering race, not a history: past
 * this many, the oldest id is dropped and a late call may run.
 */
export const PLUGIN_WORKER_ABORTED_CALLBACK_RETENTION = 256;

/**
 * Callback timeouts in a row before the worker is restarted. One slow call is
 * a slow host call; a worker that keeps missing deadlines is wedged.
 */
export const PLUGIN_WORKER_MAX_CONSECUTIVE_TIMEOUTS = 3;
