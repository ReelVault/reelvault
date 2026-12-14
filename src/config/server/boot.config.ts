import { serverConstants } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";

/**
 * Boot-lifetime configuration: values frozen once per process.
 *
 * Holds the environment-derived anchors and every setting whose definition
 * declares `onChange: { class: "restart" }`. A settings write updates the
 * store but never this snapshot, so a restart-required change applies only
 * after a restart — the definition's declaration is the enforcement, and
 * these are the only three setting keys read here. Everything else is live
 * and belongs in `liveSettings` (see `live.config.ts`).
 *
 * Each value snapshots on first read; `freezeBootConfig()` (called by the
 * composition root once the settings service has loaded the stored rows)
 * snapshots all of them up front so no later first-read can pick up a
 * mid-process write.
 */
let hlsSegmentDurationSecondsAtBoot: number | undefined;
let discoveryEnabledAtBoot: boolean | undefined;
let discoveryPortAtBoot: number | undefined;
let sessionLifetimeDaysAtBoot: number | undefined;

/** Snapshots every restart-required setting now; values already read keep their first snapshot. */
export function freezeBootConfig(): void {
	hlsSegmentDurationSecondsAtBoot ??= systemSettingsStore.get("stream.hlsSegmentDurationSeconds");
	discoveryEnabledAtBoot ??= systemSettingsStore.get("discovery.enabled");
	discoveryPortAtBoot ??= systemSettingsStore.get("discovery.port");
	sessionLifetimeDaysAtBoot ??= systemSettingsStore.get("auth.sessionLifetimeDays");
}

/** Test isolation seam: drops every snapshot so the next read re-snapshots from the store. */
export function resetBootConfigSnapshot(): void {
	hlsSegmentDurationSecondsAtBoot = undefined;
	discoveryEnabledAtBoot = undefined;
	discoveryPortAtBoot = undefined;
	sessionLifetimeDaysAtBoot = undefined;
}

export const bootConfig = {
	/** Streaming segment grid: baked into every running transcode, so it cannot change live. */
	stream: {
		get hlsSegmentDurationSeconds(): number {
			hlsSegmentDurationSecondsAtBoot ??= systemSettingsStore.get("stream.hlsSegmentDurationSeconds");

			return hlsSegmentDurationSecondsAtBoot;
		},
	},
	/** LAN discovery listener: the socket binds once at boot, so both values are boot-lifetime. */
	discovery: {
		get enabled(): boolean {
			discoveryEnabledAtBoot ??= systemSettingsStore.get("discovery.enabled");

			return discoveryEnabledAtBoot;
		},
		get port(): number {
			discoveryPortAtBoot ??= systemSettingsStore.get("discovery.port");

			return discoveryPortAtBoot;
		},
	},
	/** Session lifetime ceiling: Better Auth snapshots it at construction; the policy clamp reads the same frozen value. */
	session: {
		get lifetimeDays(): number {
			sessionLifetimeDaysAtBoot ??= systemSettingsStore.get("auth.sessionLifetimeDays");

			return sessionLifetimeDaysAtBoot;
		},
	},
	/** Environment-derived network anchors; env is fixed for the life of the process. */
	network: serverConstants.network,
};

Object.freeze(bootConfig.stream);
Object.freeze(bootConfig.discovery);
Object.freeze(bootConfig.session);
Object.freeze(bootConfig);
