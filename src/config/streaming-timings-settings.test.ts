import { expect, test } from "bun:test";
import { SYSTEM_SETTINGS } from "./system-settings.definitions";

test("streaming timing settings default to the literals they replaced", () => {
	expect(SYSTEM_SETTINGS["stream.playlistTimeoutMs"].default).toBe(30_000);
	expect(SYSTEM_SETTINGS["stream.initialSegmentTimeoutMs"].default).toBe(8_000);
	expect(SYSTEM_SETTINGS["stream.seekSegmentTimeoutMs"].default).toBe(10_000);
	expect(SYSTEM_SETTINGS["stream.recoverySegmentTimeoutMs"].default).toBe(15_000);
	expect(SYSTEM_SETTINGS["stream.heartbeatIntervalMs"].default).toBe(10_000);
	expect(SYSTEM_SETTINGS["stream.cleanupIntervalMs"].default).toBe(10_000);
	expect(SYSTEM_SETTINGS["stream.sessionLimitRetryAfterSeconds"].default).toBe(15);
	expect(SYSTEM_SETTINGS["stream.switchReleaseGraceMs"].default).toBe(2_000);
	expect(SYSTEM_SETTINGS["stream.completedRequestTtlMs"].default).toBe(60_000);
});

test("streaming timing settings stay within bounded ranges", () => {
	expect(SYSTEM_SETTINGS["stream.playlistTimeoutMs"].validate("4999")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.initialSegmentTimeoutMs"].validate("120001")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.heartbeatIntervalMs"].validate("0")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.cleanupIntervalMs"].validate("300001")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.sessionLimitRetryAfterSeconds"].validate("301")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.switchReleaseGraceMs"].validate("60001")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.completedRequestTtlMs"].validate("999")).toBeNull();
});
