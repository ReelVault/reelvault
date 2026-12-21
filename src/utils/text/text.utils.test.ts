import { describe, expect, test } from "bun:test";

import { hasControlCharacter } from "./text.utils";

describe("hasControlCharacter", () => {
	test("detects every C0 control code point and DEL", () => {
		for (let code = 0; code <= 0x1f; code++) {
			expect(hasControlCharacter(`ok${String.fromCodePoint(code)}ok`)).toBe(true);
		}
		expect(hasControlCharacter("ok\u007fok")).toBe(true);
	});

	test("accepts the printable boundary neighbours and Latin-1 high controls", () => {
		expect(hasControlCharacter(" ")).toBe(false);
		expect(hasControlCharacter("~")).toBe(false);
		expect(hasControlCharacter("\u0080")).toBe(false);
		expect(hasControlCharacter("\u009f")).toBe(false);
		expect(hasControlCharacter("\u00a0")).toBe(false);
	});

	test("detects a control character at the first and the last position", () => {
		expect(hasControlCharacter("\u0000rest")).toBe(true);
		expect(hasControlCharacter("rest\u001f")).toBe(true);
	});

	test("accepts astral characters, lone surrogates and non-ASCII text", () => {
		expect(hasControlCharacter("")).toBe(false);
		expect(hasControlCharacter("grinning \u{1F600}")).toBe(false);
		expect(hasControlCharacter("\uD800")).toBe(false);
		expect(hasControlCharacter("\uDC00")).toBe(false);
		expect(hasControlCharacter("日本語のテキスト")).toBe(false);
		expect(hasControlCharacter("https://example.com/ünïcødé")).toBe(false);
	});
});
