import { describe, expect, test } from "bun:test";

import { parseIncludes } from "./include.utils";

const ALLOWED = new Set(["state", "streams"]);

describe("parseIncludes", () => {
	test("reads comma-separated and repeated names into the same set", () => {
		expect(parseIncludes("state,streams", ALLOWED)).toEqual(new Set(["state", "streams"]));
		expect(parseIncludes(["streams", "state"], ALLOWED)).toEqual(new Set(["state", "streams"]));
	});

	test("a missing include asks for no fragments", () => {
		expect(parseIncludes(undefined, ALLOWED)).toEqual(new Set());
	});

	test("an unknown include name is refused with the stable validation code", () => {
		expect(() => parseIncludes("state,details", ALLOWED)).toThrow(
			expect.objectContaining({ category: "validation", code: "validation.invalid_include", params: { include: "details" } }),
		);
	});
});
