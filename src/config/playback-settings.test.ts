import { expect, test } from "bun:test";
import { SYSTEM_SETTINGS } from "./system-settings.definitions";

test("playback thresholds default to the literals they replaced", () => {
	expect(SYSTEM_SETTINGS["playback.completionThreshold"].default).toBe(0.9);
	expect(SYSTEM_SETTINGS["playback.progressPersistWindowMs"].default).toBe(30_000);
	expect(SYSTEM_SETTINGS["playback.positionDiscontinuitySeconds"].default).toBe(30);
	expect(SYSTEM_SETTINGS["playback.backwardPositionToleranceSeconds"].default).toBe(1);
});

test("playback thresholds accept only bounded values", () => {
	expect(SYSTEM_SETTINGS["playback.completionThreshold"].validate("0.5")).toBe(0.5);
	expect(SYSTEM_SETTINGS["playback.completionThreshold"].validate("1")).toBe(1);
	expect(SYSTEM_SETTINGS["playback.completionThreshold"].validate("1.1")).toBeNull();
	expect(SYSTEM_SETTINGS["playback.progressPersistWindowMs"].validate("4999")).toBeNull();
	expect(SYSTEM_SETTINGS["playback.positionDiscontinuitySeconds"].validate("601")).toBeNull();
	expect(SYSTEM_SETTINGS["playback.backwardPositionToleranceSeconds"].validate("31")).toBeNull();
});

test("a corrupt persisted threshold falls back to its default", () => {
	expect(SYSTEM_SETTINGS["playback.completionThreshold"].parse("2")).toBe(0.9);
});
