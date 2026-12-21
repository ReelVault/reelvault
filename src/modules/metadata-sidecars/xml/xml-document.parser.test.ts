import { describe, expect, mock, spyOn, test } from "bun:test";

import { SyntaxValidator } from "fast-xml-validator";

import { parseXmlDocumentInline } from "./xml-document.parser";

// The loader caches its import promise, so a rejection must clear it. The module
// namespace is faked with a constructor that fails once: without the reset the
// entity fallback would stay disabled for the rest of the process.
let constructions = 0;
class FakeXmlParser {
	constructor() {
		constructions++;
		if (constructions === 1) throw new Error("parser unavailable");
	}

	parse(input: string): unknown {
		return { movie: { title: input.includes("&nbsp;") ? "A&nbsp;B" : input } };
	}
}
await mock.module("fast-xml-parser", () => ({ XMLParser: FakeXmlParser }));

describe("lenient XML parser loading", () => {
	test("retries a failed load instead of caching the rejection", async () => {
		// Bun's strict parser rejects the undeclared entity, so both calls reach the lenient loader.
		expect(await parseXmlDocumentInline("<movie><title>A&nbsp;B</title></movie>")).toBeNull();

		const document = await parseXmlDocumentInline("<movie><title>A&nbsp;B</title></movie>");

		expect(document?.values).toEqual({ movie: { title: "A&nbsp;B" } });
		expect(constructions).toBe(2);
	});
});

describe("native parser precedence", () => {
	test("a document the native parser accepts never reaches the validator", async () => {
		const validate = spyOn(SyntaxValidator, "validate");
		try {
			const document = await parseXmlDocumentInline("<movie><title>Native first</title></movie>");

			expect(document?.values).toEqual({ movie: { title: "Native first" } });
			expect(validate).not.toHaveBeenCalled();
		} finally {
			validate.mockRestore();
		}
	});
});
