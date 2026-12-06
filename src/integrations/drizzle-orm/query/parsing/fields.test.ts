import { describe, expect, test } from "bun:test";
import { includesField, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { checkProperty, custom } from "../../../../../tests/helpers/property.helper";

describe("parseFields limits", () => {
	/** The error a call throws, so its code and params can be asserted. */
	function thrownBy(call: () => unknown): unknown {
		try {
			call();
		} catch (error) {
			return error;
		}

		return undefined;
	}

	test("a field list longer than the limit answers the too-long code with the limit", () => {
		expect(thrownBy(() => parseFields({ fields: "a".repeat(2049) }))).toMatchObject({
			code: "validation.fields_too_long",
			params: { max: 2048 },
		});
	});

	test("more fields than the limit answers the too-many code with the limit", () => {
		const fields = Array.from({ length: 65 }, (_, index) => `f${index}`).join(",");

		expect(thrownBy(() => parseFields({ fields }))).toMatchObject({
			code: "validation.fields_too_many",
			params: { max: 64 },
		});
	});

	test("a field nested deeper than the limit answers the too-deep code with the limit", () => {
		expect(thrownBy(() => parseFields({ fields: "a.b.c.d.e" }))).toMatchObject({
			code: "validation.fields_too_deep",
			params: { max: 4 },
		});
	});
});

describe("parseFields reserved names", () => {
	test.each(["id,a.__proto__.polluted", "__proto__.polluted", "a.constructor.prototype.polluted", "constructor"])(
		"refuses %s and leaves Object.prototype untouched",
		(fields) => {
			expect(() => parseFields({ fields })).toThrow(expect.objectContaining({ category: "validation", code: "validation.fields_invalid" }));
			expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
			expect(Object.hasOwn({}, "polluted")).toBe(false);
		},
	);
});

describe("includesField", () => {
	test("loads all relations when no projection was requested", () => {
		expect(includesField(undefined, "genres")).toBeTrue();
	});

	test("matches a relation selected directly or through a nested field", () => {
		const fields = parseFields({ fields: "id,genres.id" });

		expect(includesField(fields, "genres")).toBeTrue();
		expect(includesField(fields, "images")).toBeFalse();
	});
});

describe("parseFields prototype safety properties", () => {
	const RESERVED = ["__proto__", "constructor", "prototype"];

	function thrownBy(call: () => unknown): unknown {
		try {
			call();
		} catch (error) {
			return error;
		}

		return undefined;
	}

	test("a reserved segment anywhere in a field is refused without touching Object.prototype", () => {
		const baseline = Object.getOwnPropertyNames(Object.prototype).toSorted();

		checkProperty(
			custom((random) => {
				const path = Array.from({ length: Math.floor(random() * 3) }, () => `f${Math.floor(random() * 10)}`);
				const reserved = RESERVED[Math.floor(random() * RESERVED.length)] ?? "__proto__";
				path.splice(Math.floor(random() * (path.length + 1)), 0, reserved);

				return path.join(".");
			}),
			(field) => {
				expect(thrownBy(() => parseFields({ fields: `id,${field}` }))).toMatchObject({
					category: "validation",
					code: "validation.fields_invalid",
				});
				expect(Object.getOwnPropertyNames(Object.prototype).toSorted()).toEqual(baseline);
			},
			{ runs: 300, seed: 0x4649454c },
		);
	});

	test("an ordinary field list parses without touching Object.prototype", () => {
		const baseline = Object.getOwnPropertyNames(Object.prototype).toSorted();
		const SEGMENTS = ["id", "title", "a", "b", "genres"];

		checkProperty(
			custom((random) =>
				Array.from({ length: 1 + Math.floor(random() * 4) }, () =>
					Array.from({ length: 1 + Math.floor(random() * 3) }, () => SEGMENTS[Math.floor(random() * SEGMENTS.length)]).join("."),
				).join(","),
			),
			(fields) => {
				expect(thrownBy(() => parseFields({ fields }))).toBeUndefined();
				expect(Object.getOwnPropertyNames(Object.prototype).toSorted()).toEqual(baseline);
			},
			{ runs: 300, seed: 0x50524f54 },
		);
	});
});
