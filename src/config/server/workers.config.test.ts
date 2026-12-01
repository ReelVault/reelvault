import { afterEach, describe, expect, test } from "bun:test";
import { SYSTEM_SETTINGS } from "@/config/system-settings.definitions";
import { systemSettingsStore } from "@/config/system-settings.store";
import { workerConfig } from "./workers.config";

afterEach(() => systemSettingsStore.clearRuntimeValues());

describe("worker scheduling settings", () => {
	test("defaults match the timing literals they replaced", () => {
		expect(SYSTEM_SETTINGS["workers.scheduling.unregisteredGraceMs"].default).toBe(30_000);
		expect(SYSTEM_SETTINGS["workers.scheduling.watchdogIntervalMs"].default).toBe(5_000);
		expect(SYSTEM_SETTINGS["workers.scheduling.watchdogEscalateAfterStalls"].default).toBe(3);
		expect(SYSTEM_SETTINGS["workers.scheduling.forceReleaseGraceMs"].default).toBe(10_000);
		expect(SYSTEM_SETTINGS["workers.scheduling.idleBackoffCapMs"].default).toBe(15_000);
	});

	test("scheduling values stay inside conservative bounds", () => {
		expect(SYSTEM_SETTINGS["workers.scheduling.unregisteredGraceMs"].validate("4999")).toBeNull();
		expect(SYSTEM_SETTINGS["workers.scheduling.watchdogIntervalMs"].validate("0")).toBeNull();
		expect(SYSTEM_SETTINGS["workers.scheduling.watchdogEscalateAfterStalls"].validate("101")).toBeNull();
		expect(SYSTEM_SETTINGS["workers.scheduling.forceReleaseGraceMs"].validate("120001")).toBeNull();
		expect(SYSTEM_SETTINGS["workers.scheduling.idleBackoffCapMs"].validate("300001")).toBeNull();
	});

	test("the effective scheduling values follow the live settings", () => {
		systemSettingsStore.setRuntimeValues({
			"workers.scheduling.unregisteredGraceMs": 45_000,
			"workers.scheduling.watchdogIntervalMs": 2_000,
			"workers.scheduling.watchdogEscalateAfterStalls": 5,
			"workers.scheduling.forceReleaseGraceMs": 20_000,
			"workers.scheduling.idleBackoffCapMs": 30_000,
		});

		expect(workerConfig.workers.scheduling.unregisteredGraceMs).toBe(45_000);
		expect(workerConfig.workers.scheduling.watchdogIntervalMs).toBe(2_000);
		expect(workerConfig.workers.scheduling.watchdogEscalateAfterStalls).toBe(5);
		expect(workerConfig.workers.scheduling.forceReleaseGraceMs).toBe(20_000);
		expect(workerConfig.workers.scheduling.idleBackoffCapMs).toBe(30_000);
	});
});

describe("worker definition settings", () => {
	test("retries, backoff and retention defaults match the fixed definitions", () => {
		expect(SYSTEM_SETTINGS["workers.definitions.mediaFileAnalysis.attempts"].default).toBe(3);
		expect(SYSTEM_SETTINGS["workers.definitions.mediaFileAnalysis.backoffDelayMs"].default).toBe(2_000);
		expect(SYSTEM_SETTINGS["workers.definitions.metadataRefresh.removeOnComplete"].default).toBe(10);
		expect(SYSTEM_SETTINGS["workers.definitions.metadataRefresh.removeOnFail"].default).toBe(50);
		expect(SYSTEM_SETTINGS["workers.definitions.trickplayGenerate.attempts"].default).toBe(2);
		expect(SYSTEM_SETTINGS["workers.definitions.trickplayGenerate.backoffDelayMs"].default).toBe(30_000);
		expect(SYSTEM_SETTINGS["workers.definitions.streamInitialization.attempts"].default).toBe(1);
		expect(SYSTEM_SETTINGS["workers.definitions.downloadsProcess.attempts"].default).toBe(1);
		expect(SYSTEM_SETTINGS["workers.definitions.imageProcessing.timeoutMs"].default).toBe(300_000);
		expect(SYSTEM_SETTINGS["workers.definitions.metadataRefresh.timeoutMs"].default).toBe(3_600_000);
	});

	test("attempts and retention counts reject values outside their bounds", () => {
		expect(SYSTEM_SETTINGS["workers.definitions.mediaFileAnalysis.attempts"].validate("0")).toBeNull();
		expect(SYSTEM_SETTINGS["workers.definitions.mediaFileAnalysis.attempts"].validate("11")).toBeNull();
		expect(SYSTEM_SETTINGS["workers.definitions.libraryScan.removeOnFail"].validate("10001")).toBeNull();
		expect(SYSTEM_SETTINGS["workers.definitions.trickplayGenerate.timeoutMs"].validate("29999")).toBeNull();
	});

	test("the effective definition values follow the live settings", () => {
		systemSettingsStore.setRuntimeValues({
			"workers.definitions.mediaFileAnalysis.attempts": 5,
			"workers.definitions.mediaFileAnalysis.backoffDelayMs": 5_000,
			"workers.definitions.mediaFileAnalysis.removeOnComplete": 20,
			"workers.definitions.mediaFileAnalysis.timeoutMs": 900_000,
			"workers.definitions.trickplayGenerate.backoffDelayMs": 60_000,
			"workers.definitions.metadataRefresh.removeOnFail": 75,
		});

		const analysis = workerConfig.workers.definitions.mediaFileAnalysis;
		expect(analysis.attempts).toBe(5);
		expect(analysis.backoff.delayMs).toBe(5_000);
		expect(analysis.removeOnComplete).toBe(20);
		expect(analysis.timeoutMs).toBe(900_000);
		expect(workerConfig.workers.definitions.trickplayGenerate.backoff.delayMs).toBe(60_000);
		expect(workerConfig.workers.definitions.metadataRefresh.removeOnFail).toBe(75);
	});
});
