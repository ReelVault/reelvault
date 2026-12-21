import { expect, test } from "bun:test";

import { SYSTEM_SETTINGS } from "./system-settings.definitions";

test("streaming timing settings stay within bounded ranges", () => {
	expect(SYSTEM_SETTINGS["stream.playlistTimeoutMs"].validate("4999")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.initialSegmentTimeoutMs"].validate("120001")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.heartbeatIntervalMs"].validate("0")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.cleanupIntervalMs"].validate("300001")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.sessionLimitRetryAfterSeconds"].validate("301")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.switchReleaseGraceMs"].validate("60001")).toBeNull();
	expect(SYSTEM_SETTINGS["stream.completedRequestTtlMs"].validate("999")).toBeNull();
});
