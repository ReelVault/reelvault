import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";

type ScaledTimeoutKey =
	| "stream.playlistTimeoutMs"
	| "stream.initialSegmentTimeoutMs"
	| "stream.seekSegmentTimeoutMs"
	| "stream.recoverySegmentTimeoutMs";

/** Slow transcode cores get up to 2x the stored base, exactly as before these were settings. */
function scaledTimeout(key: ScaledTimeoutKey): number {
	return systemResourcesService.scaledTimeoutMs(systemSettingsStore.get(key));
}

export function playlistTimeoutMs(): number {
	return scaledTimeout("stream.playlistTimeoutMs");
}

export function initialSegmentTimeoutMs(): number {
	return scaledTimeout("stream.initialSegmentTimeoutMs");
}

export function seekSegmentTimeoutMs(): number {
	return scaledTimeout("stream.seekSegmentTimeoutMs");
}

export function recoverySegmentTimeoutMs(): number {
	return scaledTimeout("stream.recoverySegmentTimeoutMs");
}

export function cleanupIntervalMs(): number {
	return systemSettingsStore.get("stream.cleanupIntervalMs");
}
