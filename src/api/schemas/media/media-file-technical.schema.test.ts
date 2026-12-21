import { describe, expect, test } from "bun:test";

import { Value } from "@sinclair/typebox/value";

import { MediaFileWithTechnicalStreamsSchema } from "./media-file-technical.schema";

describe("media file projected response", () => {
	test("refuses a negative projected count", () => {
		expect(Value.Check(MediaFileWithTechnicalStreamsSchema, { id: "mf-1", audioStreamCount: -1 })).toBe(false);
	});
});
