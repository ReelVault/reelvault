import { serverConstants } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";

export interface BackoffConfig {
	readonly type: "fixed" | "exponential";
	readonly delayMs: number;
}

type BackoffSettingKey =
	| "workers.definitions.mediaFileAnalysis.backoffDelayMs"
	| "workers.definitions.mediaFileTechnicalRefresh.backoffDelayMs"
	| "workers.definitions.trickplayGenerate.backoffDelayMs"
	| "workers.definitions.mediaFileIngest.backoffDelayMs";

/** A getter keeps the shared backoff shape live when an administrator changes the delay. */
function exponentialBackoff(key: BackoffSettingKey): BackoffConfig {
	return {
		type: "exponential",
		get delayMs() {
			return systemSettingsStore.get(key);
		},
	};
}

/** Worker task queues, schedulers and per-definition concurrency, timeouts and retries. */
export const workerConfig = {
	/** Worker Task Queues & Schedulers */
	workers: {
		scheduling: {
			...serverConstants.workers.scheduling,
			get pollIntervalMs() {
				return systemSettingsStore.get("workers.scheduling.pollIntervalMs");
			},
			get unregisteredGraceMs() {
				return systemSettingsStore.get("workers.scheduling.unregisteredGraceMs");
			},
			get watchdogIntervalMs() {
				return systemSettingsStore.get("workers.scheduling.watchdogIntervalMs");
			},
			get watchdogEscalateAfterStalls() {
				return systemSettingsStore.get("workers.scheduling.watchdogEscalateAfterStalls");
			},
			get forceReleaseGraceMs() {
				return systemSettingsStore.get("workers.scheduling.forceReleaseGraceMs");
			},
			get idleBackoffCapMs() {
				return systemSettingsStore.get("workers.scheduling.idleBackoffCapMs");
			},
		},
		definitions: {
			...serverConstants.workers.fixedDefinitions,
			libraryScan: {
				...serverConstants.workers.fixedDefinitions.libraryScan,
				get timeoutMs() {
					return systemSettingsStore.get("workers.definitions.libraryScan.timeoutMs");
				},
				get removeOnComplete() {
					return systemSettingsStore.get("workers.definitions.libraryScan.removeOnComplete");
				},
				get removeOnFail() {
					return systemSettingsStore.get("workers.definitions.libraryScan.removeOnFail");
				},
			},
			imageProcessing: {
				get concurrency() {
					return systemSettingsStore.get("workers.definitions.imageProcessing.concurrency");
				},
				get timeoutMs() {
					return systemSettingsStore.get("workers.definitions.imageProcessing.timeoutMs");
				},
				get removeOnComplete() {
					return systemSettingsStore.get("workers.definitions.imageProcessing.removeOnComplete");
				},
				get removeOnFail() {
					return systemSettingsStore.get("workers.definitions.imageProcessing.removeOnFail");
				},
				priorities: { metadata: 1, season: 2, episode: 3, person: 4 },
			},
			mediaFileAnalysis: {
				get concurrency() {
					return systemSettingsStore.get("workers.definitions.mediaFileAnalysis.concurrency");
				},
				get timeoutMs() {
					return systemSettingsStore.get("workers.definitions.mediaFileAnalysis.timeoutMs");
				},
				get attempts() {
					return systemSettingsStore.get("workers.definitions.mediaFileAnalysis.attempts");
				},
				get backoff() {
					return exponentialBackoff("workers.definitions.mediaFileAnalysis.backoffDelayMs");
				},
				get removeOnComplete() {
					return systemSettingsStore.get("workers.definitions.mediaFileAnalysis.removeOnComplete");
				},
				get removeOnFail() {
					return systemSettingsStore.get("workers.definitions.mediaFileAnalysis.removeOnFail");
				},
			},
			mediaFileTechnicalRefresh: {
				get concurrency() {
					return systemSettingsStore.get("workers.definitions.mediaFileTechnicalRefresh.concurrency");
				},
				get timeoutMs() {
					return systemSettingsStore.get("workers.definitions.mediaFileTechnicalRefresh.timeoutMs");
				},
				get attempts() {
					return systemSettingsStore.get("workers.definitions.mediaFileTechnicalRefresh.attempts");
				},
				get backoff() {
					return exponentialBackoff("workers.definitions.mediaFileTechnicalRefresh.backoffDelayMs");
				},
				get removeOnComplete() {
					return systemSettingsStore.get("workers.definitions.mediaFileTechnicalRefresh.removeOnComplete");
				},
				get removeOnFail() {
					return systemSettingsStore.get("workers.definitions.mediaFileTechnicalRefresh.removeOnFail");
				},
			},
			metadataRefresh: {
				get concurrency() {
					return systemSettingsStore.get("workers.definitions.metadataRefresh.concurrency");
				},
				get timeoutMs() {
					return systemSettingsStore.get("workers.definitions.metadataRefresh.timeoutMs");
				},
				get removeOnComplete() {
					return systemSettingsStore.get("workers.definitions.metadataRefresh.removeOnComplete");
				},
				get removeOnFail() {
					return systemSettingsStore.get("workers.definitions.metadataRefresh.removeOnFail");
				},
			},
			// Overrides the spread above: each stream-init task spawns an FFmpeg
			// process, so concurrency derives from measured CPU capacity — a weak
			// 12-thread box gets 1-2 parallel stream starts, a fast one gets 2.
			streamInitialization: {
				get concurrency() {
					return systemResourcesService.getHeavySubprocessConcurrency();
				},
				get timeoutMs() {
					return systemSettingsStore.get("workers.definitions.streamInitialization.timeoutMs");
				},
				get attempts() {
					return systemSettingsStore.get("workers.definitions.streamInitialization.attempts");
				},
				get removeOnComplete() {
					return systemSettingsStore.get("workers.definitions.streamInitialization.removeOnComplete");
				},
				get removeOnFail() {
					return systemSettingsStore.get("workers.definitions.streamInitialization.removeOnFail");
				},
			},
			// One file at a time — the generator itself reads one frame at a time.
			// Two attempts allow a transient storage read to recover, while a file
			// that keeps timing out fails instead of being requeued forever.
			trickplayGenerate: {
				concurrency: 1,
				get timeoutMs() {
					return systemSettingsStore.get("workers.definitions.trickplayGenerate.timeoutMs");
				},
				get attempts() {
					return systemSettingsStore.get("workers.definitions.trickplayGenerate.attempts");
				},
				get backoff() {
					return exponentialBackoff("workers.definitions.trickplayGenerate.backoffDelayMs");
				},
				get removeOnComplete() {
					return systemSettingsStore.get("workers.definitions.trickplayGenerate.removeOnComplete");
				},
				get removeOnFail() {
					return systemSettingsStore.get("workers.definitions.trickplayGenerate.removeOnFail");
				},
			},
			// Each run spawns an ffmpeg encode, so concurrency derives from the
			// same capacity budget as software transcodes — the per-profile
			// limit still gates how many of them one profile may hold at once.
			downloadsProcess: {
				get concurrency() {
					// Playback has priority: downloads get the software-encode slots
					// streams are not using, and never fewer than one (0 means "auto"
					// to the worker registry). Both sides read the same limit (admin
					// pin or CPU-derived). Measured on 4 pinned cores: 4 streams
					// + 4 downloads doubled each stream's wall (3.5 -> 7.1 s), while
					// 4 streams + 1 download cost 4.3 s.
					const available = systemResourcesService.getSoftwareTranscodeLimit() - systemResourcesService.getActiveSoftwareStreams();

					return Math.max(1, available);
				},
				get timeoutMs() {
					return systemSettingsStore.get("workers.definitions.downloadsProcess.timeoutMs");
				},
				get attempts() {
					return systemSettingsStore.get("workers.definitions.downloadsProcess.attempts");
				},
				get removeOnComplete() {
					return systemSettingsStore.get("workers.definitions.downloadsProcess.removeOnComplete");
				},
				get removeOnFail() {
					return systemSettingsStore.get("workers.definitions.downloadsProcess.removeOnFail");
				},
			},
			// Overrides the spread: ingest runs an ffprobe plus catalog writes per
			// file — derive from measured CPU capacity, not a fixed number.
			mediaFileIngest: {
				get concurrency() {
					return systemResourcesService.getIngestConcurrency();
				},
				get timeoutMs() {
					return systemSettingsStore.get("workers.definitions.mediaFileIngest.timeoutMs");
				},
				get attempts() {
					return systemSettingsStore.get("workers.definitions.mediaFileIngest.attempts");
				},
				get backoff() {
					return exponentialBackoff("workers.definitions.mediaFileIngest.backoffDelayMs");
				},
				get removeOnComplete() {
					return systemSettingsStore.get("workers.definitions.mediaFileIngest.removeOnComplete");
				},
				get removeOnFail() {
					return systemSettingsStore.get("workers.definitions.mediaFileIngest.removeOnFail");
				},
			},
		},
	},
};
