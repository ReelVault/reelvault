import { describe, expect, test } from "bun:test";

import { applyFields, includesField, type ParsedFieldsConfig, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";

import { checkProperty, custom } from "../../../../../tests/helpers/property.helper";

describe("parseFields cache", () => {
	test("a repeated parse of the same string reuses the cached config", () => {
		const first = parseFields({ fields: "id,title,overview,genres.id" });
		const second = parseFields({ fields: "id,title,overview,genres.id" });

		expect(second).toBe(first);
		expect(second.fields).toEqual(["id", "title", "overview", "genres.id"]);
		expect(second.relations).toEqual({ genres: ["id"] });
	});

	test("a cached config whose original string was mutated is wrapped with the requested one", () => {
		const fields = "id,title,releaseDate";
		// The hit path normally returns the stored config; a caller mutation is the only way
		// its `__original` can stop matching the key, and then the wrapper must still answer
		// the string that was asked for. Restored below so the shared cache stays clean.
		const cached: ParsedFieldsConfig = parseFields({ fields });
		cached.__original = "mutated";
		try {
			const wrapped = parseFields({ fields });

			expect(wrapped).not.toBe(cached);
			expect(wrapped.__original).toBe(fields);
			expect(wrapped.fields).toBe(cached.fields);
			expect(applyFields({ id: "1", title: "T", releaseDate: "2020-01-01", overview: "x" }, wrapped)).toEqual({
				id: "1",
				title: "T",
				releaseDate: "2020-01-01",
			});
		} finally {
			cached.__original = fields;
		}
	});
});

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

	test.each(["a.__proto__,x.y.z.w.q", "__proto__.polluted,a.b.c.d.e", "constructor,a.b.c.d.e"])(
		"a list holding both a too-deep field and a reserved segment answers too-deep: %s",
		(fields) => {
			expect(thrownBy(() => parseFields({ fields }))).toMatchObject({
				code: "validation.fields_too_deep",
				params: { max: 4 },
			});
		},
	);
});

describe("parseFields empty path segments", () => {
	const cases: ReadonlyArray<{
		fields: string;
		relations: Record<string, string[]>;
		source: Record<string, unknown>;
		picked: Record<string, unknown>;
	}> = [
		{ fields: "a..b", relations: { a: [".b"] }, source: { a: { b: 1, c: 2 } }, picked: { a: { b: 1 } } },
		{ fields: "a.", relations: { a: [""] }, source: { a: { b: 1 } }, picked: { a: {} } },
		{ fields: ".a", relations: { "": ["a"] }, source: { a: 1, b: 2 }, picked: { a: 1 } },
	];

	test.each(cases)("keeps the empty-segment relations and picks for $fields", ({ fields, relations, source, picked }) => {
		const config = parseFields({ fields });

		expect(config.relations).toEqual(relations);
		expect(applyFields(source, config)).toEqual(picked);
	});
});

describe("parseFields parsed output", () => {
	test("a nested browse projection parses to its fields, relations and original string", () => {
		const config = parseFields({ fields: "id,title,genres.id,genres.name,images.id" });

		expect(config.fields).toEqual(["id", "title", "genres.id", "genres.name", "images.id"]);
		expect(config.relations).toEqual({ genres: ["id", "name"], images: ["id"] });
		expect(config.__original).toBe("id,title,genres.id,genres.name,images.id");
		expect(
			applyFields({ id: "m1", title: "Matrix", overview: "hidden", genres: [{ id: "g1", name: "Sci-Fi", slug: "sci-fi" }] }, config),
		).toEqual({
			id: "m1",
			title: "Matrix",
			genres: [{ id: "g1", name: "Sci-Fi" }],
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

describe("applyFields with a maskless config", () => {
	test("reuses the mask it builds for the next row", () => {
		const config: ParsedFieldsConfig<"title,genres.id,id"> = {
			fields: ["title", "genres.id", "id"],
			relations: { genres: ["id"] },
			__original: undefined,
		};

		expect(
			applyFields({ id: "m1", title: "Matrix", overview: "hidden", genres: [{ id: "g1", name: "Sci-Fi", slug: "sci-fi" }] }, config),
		).toEqual({ title: "Matrix", genres: [{ id: "g1" }], id: "m1" });
		expect(config._mask).toEqual({ title: true, genres: { id: true }, id: true });

		const mask = config._mask;
		expect(
			applyFields({ id: "m2", title: "Alien", overview: "hidden", genres: [{ id: "g2", name: "Horror", slug: "horror" }] }, config),
		).toEqual({
			title: "Alien",
			genres: [{ id: "g2" }],
			id: "m2",
		});
		expect(config._mask).toBe(mask);
	});

	test("returns the row untouched for an empty config", () => {
		const config: ParsedFieldsConfig = { fields: [], relations: {}, __original: undefined };

		expect(applyFields({ id: "m1", title: "Matrix" }, config)).toEqual({ id: "m1", title: "Matrix" });
	});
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

	test("reuses the field set it builds for a setless config", () => {
		const config: ParsedFieldsConfig = { fields: ["id", "genres.id"], relations: { genres: ["id"] }, __original: undefined };

		expect(includesField(config, "genres")).toBeTrue();
		expect([...(config._fieldSet ?? [])].toSorted()).toEqual(["genres.*", "genres.id", "id"]);

		const fieldSet = config._fieldSet;
		expect(includesField(config, "images")).toBeFalse();
		expect(includesField(config, "id")).toBeTrue();
		expect(config._fieldSet).toBe(fieldSet);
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
