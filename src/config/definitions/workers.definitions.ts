import { HOUR, MINUTE } from "@/config/server/server.constants";
import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("workers");

/** Stall timeouts in milliseconds: one minute to one day, default two hours (the former constant). */
function stallTimeoutMs<K extends string>(key: K) {
	return creator.number(key, 60_000, 86_400_000, 2 * HOUR, { unit: "ms" });
}

/** Job timeouts keep a generous floor so a typo cannot abandon a healthy job instantly. */
function jobTimeoutMs<K extends string>(key: K, defaultMs: number) {
	return creator.number(key, 30_000, 86_400_000, defaultMs, { unit: "ms" });
}

function attempts<K extends string>(key: K, defaultAttempts: number) {
	return creator.number(key, 1, 10, defaultAttempts);
}

function backoffDelayMs<K extends string>(key: K, defaultMs: number) {
	return creator.number(key, 100, 5 * MINUTE, defaultMs, { unit: "ms" });
}

function retentionCount<K extends string>(key: K, defaultValue: number) {
	return creator.number(key, 0, 10_000, defaultValue);
}

export const WORKERS_SETTINGS_DEFINITIONS = defineSettings(
	creator.number("workers.scheduling.pollIntervalMs", 100, 60_000, 1000, { unit: "ms" }),
	creator.number("workers.scheduling.unregisteredGraceMs", 5_000, 600_000, 30_000, { unit: "ms" }),
	creator.number("workers.scheduling.watchdogIntervalMs", 1_000, 60_000, 5_000, { unit: "ms" }),
	creator.number("workers.scheduling.watchdogEscalateAfterStalls", 1, 100, 3),
	creator.number("workers.scheduling.forceReleaseGraceMs", 1_000, 120_000, 10_000, { unit: "ms" }),
	creator.number("workers.scheduling.idleBackoffCapMs", 1_000, 300_000, 15_000, { unit: "ms" }),

	creator.number("workers.definitions.imageProcessing.concurrency", 0, 16, 0),
	jobTimeoutMs("workers.definitions.imageProcessing.timeoutMs", 5 * MINUTE),
	retentionCount("workers.definitions.imageProcessing.removeOnComplete", 100),
	retentionCount("workers.definitions.imageProcessing.removeOnFail", 100),

	creator.number("workers.definitions.mediaFileAnalysis.concurrency", 0, 16, 0),
	jobTimeoutMs("workers.definitions.mediaFileAnalysis.timeoutMs", 10 * MINUTE),
	attempts("workers.definitions.mediaFileAnalysis.attempts", 3),
	backoffDelayMs("workers.definitions.mediaFileAnalysis.backoffDelayMs", 2_000),
	retentionCount("workers.definitions.mediaFileAnalysis.removeOnComplete", 100),
	retentionCount("workers.definitions.mediaFileAnalysis.removeOnFail", 100),

	creator.number("workers.definitions.mediaFileTechnicalRefresh.concurrency", 0, 16, 0),
	jobTimeoutMs("workers.definitions.mediaFileTechnicalRefresh.timeoutMs", 10 * MINUTE),
	attempts("workers.definitions.mediaFileTechnicalRefresh.attempts", 3),
	backoffDelayMs("workers.definitions.mediaFileTechnicalRefresh.backoffDelayMs", 2_000),
	retentionCount("workers.definitions.mediaFileTechnicalRefresh.removeOnComplete", 100),
	retentionCount("workers.definitions.mediaFileTechnicalRefresh.removeOnFail", 100),

	creator.number("workers.definitions.metadataRefresh.concurrency", 0, 16, 0),
	jobTimeoutMs("workers.definitions.metadataRefresh.timeoutMs", HOUR),
	retentionCount("workers.definitions.metadataRefresh.removeOnComplete", 10),
	retentionCount("workers.definitions.metadataRefresh.removeOnFail", 50),

	stallTimeoutMs("workers.definitions.libraryScan.timeoutMs"),
	retentionCount("workers.definitions.libraryScan.removeOnComplete", 100),
	retentionCount("workers.definitions.libraryScan.removeOnFail", 100),

	jobTimeoutMs("workers.definitions.streamInitialization.timeoutMs", 2 * MINUTE),
	attempts("workers.definitions.streamInitialization.attempts", 1),
	retentionCount("workers.definitions.streamInitialization.removeOnComplete", 100),
	retentionCount("workers.definitions.streamInitialization.removeOnFail", 100),

	jobTimeoutMs("workers.definitions.trickplayGenerate.timeoutMs", 30 * MINUTE),
	attempts("workers.definitions.trickplayGenerate.attempts", 2),
	backoffDelayMs("workers.definitions.trickplayGenerate.backoffDelayMs", 30_000),
	retentionCount("workers.definitions.trickplayGenerate.removeOnComplete", 100),
	retentionCount("workers.definitions.trickplayGenerate.removeOnFail", 100),

	stallTimeoutMs("workers.definitions.downloadsProcess.timeoutMs"),
	attempts("workers.definitions.downloadsProcess.attempts", 1),
	retentionCount("workers.definitions.downloadsProcess.removeOnComplete", 100),
	retentionCount("workers.definitions.downloadsProcess.removeOnFail", 100),

	jobTimeoutMs("workers.definitions.mediaFileIngest.timeoutMs", 30 * MINUTE),
	attempts("workers.definitions.mediaFileIngest.attempts", 3),
	backoffDelayMs("workers.definitions.mediaFileIngest.backoffDelayMs", 2_000),
	retentionCount("workers.definitions.mediaFileIngest.removeOnComplete", 100),
	retentionCount("workers.definitions.mediaFileIngest.removeOnFail", 100),
);
