import { describe, expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import { MediaFileWithTechnicalStreamsSchema } from "./media-file-technical.schema";

describe("media file projected response", () => {
	test("keeps the requested stream counts in a validated response", () => {
		expect(Value.Check(MediaFileWithTechnicalStreamsSchema, { id: "mf-1", audioStreamCount: 2, subtitleCount: 3 })).toBe(true);
	});

	test("refuses a negative projected count", () => {
		expect(Value.Check(MediaFileWithTechnicalStreamsSchema, { id: "mf-1", audioStreamCount: -1 })).toBe(false);
	});
});
