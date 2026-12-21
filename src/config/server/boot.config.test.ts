import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { SETTING_KEYS, SYSTEM_SETTINGS } from "@/config/system-settings.definitions";
import { systemSettingsStore } from "@/config/system-settings.store";

import { bootConfig, freezeBootConfig, resetBootConfigSnapshot } from "./boot.config";
import { liveSettings } from "./live.config";

const RESTART_KEYS = ["auth.sessionLifetimeDays", "discovery.enabled", "discovery.port", "stream.hlsSegmentDurationSeconds"] as const;
const MODULE_SCOPE_CAPTURE = /^const \w+ = serverConfig\./;

afterEach(() => {
	resetBootConfigSnapshot();
	systemSettingsStore.clearRuntimeValues();
});

test("bootConfig freezes restart-required values while liveSettings keeps following the store", () => {
	resetBootConfigSnapshot();
	systemSettingsStore.setRuntimeValue("stream.hlsSegmentDurationSeconds", 10);
	systemSettingsStore.setRuntimeValue("stream.maxSessions", 7);
	freezeBootConfig();

	systemSettingsStore.setRuntimeValue("stream.hlsSegmentDurationSeconds", 20);
	systemSettingsStore.setRuntimeValue("stream.maxSessions", 9);

	expect(bootConfig.stream.hlsSegmentDurationSeconds).toBe(10);
	expect(liveSettings.stream.maxSessions).toBe(9);
});

test("the restart-required keys are exactly the boot snapshot keys and no live section", () => {
	const restartKeys = SETTING_KEYS.filter((key) => SYSTEM_SETTINGS[key].restartRequired === true).toSorted();

	expect(restartKeys).toEqual([...RESTART_KEYS]);
	expect(Object.keys(bootConfig).toSorted()).toEqual(["discovery", "network", "session", "stream"]);
	expect("discovery" in liveSettings).toBe(false);
	expect("session" in liveSettings).toBe(false);
});

test("every setting declares an effect class and restartRequired matches the restart class", () => {
	const classes = new Set(["none", "cache", "service", "restart"]);
	const mismatches = SETTING_KEYS.filter((key) => {
		const definition = SYSTEM_SETTINGS[key];

		return !classes.has(definition.onChange.class) || (definition.restartRequired === true) !== (definition.onChange.class === "restart");
	});

	expect(mismatches).toEqual([]);
});

test("keys whose writes need a side effect declare exactly that effect", () => {
	expect(SYSTEM_SETTINGS["scanning.autoWatcherEnabled"].onChange).toEqual({ class: "service", services: ["watcherSync"] });
	expect(SYSTEM_SETTINGS["scanning.watcherFallbackIntervalMinutes"].onChange).toEqual({ class: "service", services: ["watcherSync"] });
	expect(SYSTEM_SETTINGS["scanning.scheduledScanIntervalHours"].onChange).toEqual({ class: "service", services: ["watcherSync"] });
	expect(SYSTEM_SETTINGS["ffmpeg.preset"].onChange).toEqual({ class: "service", services: ["ffmpegReload"] });
	expect(SYSTEM_SETTINGS["ffprobe.path"].onChange).toEqual({ class: "service", services: ["ffmpegReload"] });
	expect(SYSTEM_SETTINGS["system.logs.level"].onChange).toEqual({ class: "service", services: ["logLevel"] });
	expect(SYSTEM_SETTINGS["system.resources.monitoringEnabled"].onChange).toEqual({
		class: "service",
		services: ["monitoring", "cpuMetrics"],
	});
	expect(SYSTEM_SETTINGS["system.resources.cpuProfile"].onChange).toEqual({ class: "service", services: ["cpuMetrics"] });
	expect(SYSTEM_SETTINGS["system.rescue.enabled"].onChange).toEqual({ class: "service", services: ["rescue"] });
	expect(SYSTEM_SETTINGS["profiles.defaultPreferences.autoplay"].onChange).toEqual({ class: "cache", invalidate: ["responseBodies"] });
	expect(SYSTEM_SETTINGS["plugins.providers.detailsCacheTtlMs"].onChange).toEqual({ class: "cache", invalidate: ["providerDetails"] });
	expect(SYSTEM_SETTINGS["catalog.newContentWindowDays"].onChange).toEqual({
		class: "cache",
		invalidate: ["facets", "filterOptions", "responseBodies"],
	});
	expect(SYSTEM_SETTINGS["playback.completionThreshold"].onChange).toEqual({ class: "cache", invalidate: ["responseBodies"] });
	expect(SYSTEM_SETTINGS["stream.hlsSegmentDurationSeconds"].onChange).toEqual({ class: "restart" });
});

function readTree(dir: string): Array<{ path: string; source: string }> {
	const entries = readdirSync(dir, { withFileTypes: true });
	const files: Array<{ path: string; source: string }> = [];
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...readTree(path));
		else if (entry.name.endsWith(".ts")) files.push({ path, source: readFileSync(path, "utf8") });
	}

	return files;
}

test("restart-required keys are read only through bootConfig", () => {
	const bootSource = readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "boot.config.ts"), "utf8");
	const bootReads = [
		...new Set([...bootSource.matchAll(/systemSettingsStore\.get\("([^"]+)"\)/g)].flatMap((match) => (match[1] ? [match[1]] : []))),
	].toSorted();

	expect(bootReads).toEqual([...RESTART_KEYS]);

	// Better Auth reads its session lifetime straight from the settings table at
	// module load (the store is not loaded yet); that construction-time snapshot
	// is the boot read, so the file is excluded here and nowhere else is.
	const offenders = readTree(fileURLToPath(new URL("../../", import.meta.url)))
		.filter(({ path }) => !(path.includes("/definitions/") || path.endsWith("/boot.config.ts") || path.endsWith(".test.ts")))
		.filter(({ path }) => !path.endsWith("integrations/better-auth/better-auth.config.ts"))
		.flatMap(({ path, source }) => RESTART_KEYS.filter((key) => source.includes(`"${key}"`)).map((key) => `${path} reads ${key}`));

	expect(offenders).toEqual([]);
});

test("the ffmpeg runner reads its output ceilings at call time, never at module scope", () => {
	const ffmpegDir = fileURLToPath(new URL("../../integrations/ffmpeg/", import.meta.url));
	const offenders = readTree(ffmpegDir)
		.filter(({ path }) => !path.endsWith(".test.ts"))
		.flatMap(({ path, source }) =>
			source
				.split("\n")
				.filter((line) => MODULE_SCOPE_CAPTURE.test(line))
				.map((line) => `${path}: ${line.trim()}`),
		);

	expect(offenders).toEqual([]);
});
