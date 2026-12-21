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

/**
 * Host surfaces the worker bridge carries today: plain-data reads and the
 * void event registration. Everything else is refused by the worker proxy -
 * a Promise where the SDK promises a plain value or a void registration would
 * be silently wrong - until its slice is bridged.
 */
export const PLUGIN_WORKER_SUPPORTED_HOST_SURFACES: ReadonlySet<string> = new Set([
	"events.on",
	"media.get",
	"media.getRevision",
	"media.listEpisodeFilesBySeason",
	"media.listAllMediaFiles",
	"metadata.get",
	"metadata.list",
	"metadata.findByExternalId",
	"metadata.findManyByExternalIds",
	"artifacts.list",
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
]);

/**
 * Capabilities whose host methods the bridge can serve. Worker isolation is
 * refused for a plugin that declares anything else, instead of loading it and
 * failing on its first unsupported call.
 */
export const PLUGIN_WORKER_SUPPORTED_CAPABILITIES: ReadonlySet<PluginCapabilityName> = new Set([
	"eventHandler",
	"mediaRead",
	"metadataRead",
	"artifactsRead",
	"historyRead",
	"storage",
]);

/**
 * Host methods whose SDK signature is `void`: the plugin registers something
 * and never awaits an answer. The adapter holds them until setup resolves
 * (the setup barrier), so a registration made in setup can never run before
 * setup returns and no handler is re-entered mid-setup.
 */
export const PLUGIN_WORKER_SYNC_HOST_SURFACES: ReadonlySet<string> = new Set(["events.on"]);

/** The worker's name in thread listings and crash reports. */
export const PLUGIN_WORKER_THREAD_PREFIX = "plugin:";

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
