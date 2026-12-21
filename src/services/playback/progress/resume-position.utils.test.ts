import { describe, expect, test } from "bun:test";

import { selectCompatibleProgress } from "@reelvault/sdk/common/playback-progress.utils";

import { resumePositionSeconds } from "./resume-position.utils";

function savedProgress(mediaFileId: string, duration: number, overrides: { position?: number; completed?: boolean } = {}) {
	return {
		mediaFileId,
		position: overrides.position ?? 600,
		duration,
		completed: overrides.completed ?? false,
	};
}

describe("selectCompatibleProgress", () => {
	test("returns the first compatible candidate in the order supplied by the caller", () => {
		const result = selectCompatibleProgress([savedProgress("exact-file", 1200), savedProgress("other-version", 1200)], 1200);

		expect(result?.mediaFileId).toBe("exact-file");
	});

	test("falls back to the aggregate when the exact file's saved duration no longer fits", () => {
		const result = selectCompatibleProgress([savedProgress("exact-file", 1800), savedProgress("other-version", 1200)], 1200);

		expect(result?.mediaFileId).toBe("other-version");
	});

	test("returns null when no saved duration fits the opened file", () => {
		const result = selectCompatibleProgress([savedProgress("other-version", 1800)], 1200);

		expect(result).toBeNull();
	});

	test("accepts a two-second duration difference", () => {
		const result = selectCompatibleProgress([savedProgress("near-version", 1202)], 1200);

		expect(result?.mediaFileId).toBe("near-version");
	});

	test("accepts progress when the saved duration is unknown", () => {
		const result = selectCompatibleProgress([savedProgress("unknown-duration", 0)], 1200);

		expect(result?.mediaFileId).toBe("unknown-duration");
	});

	test("accepts progress when the opened file's duration is unknown", () => {
		const result = selectCompatibleProgress([savedProgress("saved-duration", 1200)], null);

		expect(result?.mediaFileId).toBe("saved-duration");
	});
});

describe("resumePositionSeconds", () => {
	test("returns the saved position in whole seconds for unfinished playback", () => {
		expect(resumePositionSeconds(savedProgress("file", 1200, { position: 754.5 }), 1200)).toBe(754);
	});

	test("returns null for completed progress", () => {
		expect(resumePositionSeconds(savedProgress("file", 1200, { position: 600, completed: true }), 1200)).toBeNull();
	});

	test("returns null near the end even when the row is not marked completed", () => {
		expect(resumePositionSeconds(savedProgress("file", 1200, { position: 1080 }), 1200)).toBeNull();
	});

	test("returns null for a zero or negative saved position", () => {
		expect(resumePositionSeconds(savedProgress("file", 1200, { position: 0 }), 1200)).toBeNull();
		expect(resumePositionSeconds(savedProgress("file", 1200, { position: -5 }), 1200)).toBeNull();
	});

	test("returns null when the saved runtime does not fit the target file", () => {
		expect(resumePositionSeconds(savedProgress("file", 1800, { position: 600 }), 1200)).toBeNull();
	});

	test("returns null without progress", () => {
		expect(resumePositionSeconds(null, 1200)).toBeNull();
	});
});
