import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("workers");

/** Stall timeouts in milliseconds: one minute to one day, default two hours (the former constant). */
function stallTimeoutMs<K extends string>(key: K) {
	return creator.number(key, 60_000, 86_400_000, 7_200_000, { unit: "ms" });
}

export const WORKERS_SETTINGS_DEFINITIONS = defineSettings(
	creator.number("workers.scheduling.pollIntervalMs", 100, 60_000, 1000, { unit: "ms" }),
	creator.number("workers.definitions.imageProcessing.concurrency", 0, 16, 0),
	creator.number("workers.definitions.mediaFileAnalysis.concurrency", 0, 16, 0),
	creator.number("workers.definitions.mediaFileTechnicalRefresh.concurrency", 0, 16, 0),
	creator.number("workers.definitions.metadataRefresh.concurrency", 0, 16, 0),
	stallTimeoutMs("workers.definitions.libraryScan.timeoutMs"),
	stallTimeoutMs("workers.definitions.downloadsProcess.timeoutMs"),
);
