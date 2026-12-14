import { CPU_PROFILE_OPTIONS } from "@/config/system-settings.types";
import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("resources", { onChange: { class: "service", services: ["cpuMetrics"] } });

export const RESOURCES_SETTINGS_DEFINITIONS = defineSettings(
	creator.enum("system.resources.cpuProfile", CPU_PROFILE_OPTIONS, "balanced"),

	creator.number("system.resources.maxCpuCores", 0, 256, 0),
	creator.number("system.resources.reservedCoresForWeb", 0, 64, 0),
	creator.number("system.resources.ffmpegMaxThreads", 0, 32, 0),
	creator.number("system.resources.workerPoolMaxConcurrent", 0, 64, 0),

	creator.boolean("system.resources.monitoringEnabled", true, { onChange: { class: "service", services: ["monitoring", "cpuMetrics"] } }),
	creator.number("system.resources.monitoringIntervalMs", 1000, 60_000, 5000, {
		unit: "ms",
		onChange: { class: "service", services: ["monitoring", "cpuMetrics"] },
	}),

	creator.number("system.resources.memoryThresholdPercent", 50, 99, 85),
	creator.number("system.resources.memoryCriticalPercent", 80, 99, 95),

	creator.number("system.resources.diskThresholdPercent", 50, 99, 90),

	creator.boolean("system.resources.enableDynamicThrottling", true),
	creator.number("system.resources.throttleLowPriorityAbovePercent", 50, 95, 80),

	creator.number("system.resources.streamingGuaranteedCores", 0, 16, 1),

	// Last-resort protection: when the event loop or machine is drowning, pause all
	// non-streaming background work (worker claims + plugin ffmpeg) until healthy again.
	creator.boolean("system.rescue.enabled", true, { onChange: { class: "service", services: ["rescue"] } }),

	// Max event-loop lag (timer drift) tolerated before a breach is recorded.
	creator.number("system.rescue.eventLoopLagMs", 50, 5000, 250, { onChange: { class: "service", services: ["rescue"] } }),

	// Breach must persist this long before rescue kicks in (avoid reacting to spikes).
	creator.number("system.rescue.sustainMs", 0, 300_000, 15_000, { onChange: { class: "service", services: ["rescue"] } }),

	// Machine must stay healthy this long before rescue releases and background work resumes.
	creator.number("system.rescue.releaseMs", 5000, 600_000, 60_000, { onChange: { class: "service", services: ["rescue"] } }),
);
