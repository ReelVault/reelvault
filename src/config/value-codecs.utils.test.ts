import { describe, expect, test } from "bun:test";

import { createValueCodecs } from "./value-codecs.utils";

describe("boolean value codec", () => {
	const codec = createValueCodecs().boolean();

	test("rejects a value that is not a boolean with null", () => {
		expect(codec.parse("yes")).toBeNull();
	});

	test("accepts only real booleans", () => {
		expect(codec.accept(true)).toBe(true);
		expect(codec.accept(false)).toBe(false);
		expect(codec.accept("true")).toBeNull();
		expect(codec.accept(1)).toBeNull();
		expect(codec.accept(null)).toBeNull();
	});
});

describe("number value codec", () => {
	const codec = createValueCodecs().number(0, 10);

	test("accepts finite numbers inside the closed bounds", () => {
		expect(codec.accept(0)).toBe(0);
		expect(codec.accept(10)).toBe(10);
		expect(codec.accept(5.5)).toBe(5.5);
		expect(codec.accept(-1)).toBeNull();
		expect(codec.accept(11)).toBeNull();
		expect(codec.accept(Number.NaN)).toBeNull();
		expect(codec.accept(Number.POSITIVE_INFINITY)).toBeNull();
		expect(codec.accept("5")).toBeNull();
		expect(codec.accept(null)).toBeNull();
	});
});

describe("enum value codec", () => {
	const codec = createValueCodecs().enum(["calm", "strict"] as const);

	test("accepts only a listed option", () => {
		expect(codec.accept("calm")).toBe("calm");
		expect(codec.accept("strict")).toBe("strict");
		expect(codec.accept("other")).toBeNull();
		expect(codec.accept(1)).toBeNull();
		expect(codec.accept(null)).toBeNull();
	});
});

describe("string array value codec", () => {
	const codec = createValueCodecs().stringArray();

	test("serializes as a JSON list, the same form every settings path stores", () => {
		expect(codec.serialize(["en", "de"])).toBe('["en","de"]');
		expect(codec.serialize([])).toBe("[]");
	});
});

describe("string value codecs", () => {
	const codecs = createValueCodecs();

	test("accept a non-empty string after trimming", () => {
		expect(codecs.string().accept("  title  ")).toBe("title");
		expect(codecs.string().accept("   ")).toBeNull();
		expect(codecs.string().accept(7)).toBeNull();
		expect(codecs.nullableString().accept("  pl  ")).toBe("pl");
		expect(codecs.nullableString().accept("")).toBeNull();
		expect(codecs.nullableString().accept(null)).toBeNull();
	});

	test("accept a string array and drop blank entries", () => {
		expect(codecs.stringArray().accept(["en", " de ", ""])).toEqual(["en", "de"]);
		expect(codecs.stringArray().accept([])).toEqual([]);
		expect(codecs.stringArray().accept(["en", 2])).toBeNull();
		expect(codecs.stringArray().accept("en,de")).toBeNull();
		expect(codecs.stringArray().accept(null)).toBeNull();
	});
});
