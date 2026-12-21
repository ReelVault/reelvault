import { describe, expect, test } from "bun:test";

import { insertMetadata } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { getById, parseImageTypes } from "./catalog-reads.reader";

const db = useTestDatabase();

describe("parseImageTypes", () => {
	test("an absent imageTypes value returns undefined", () => {
		expect(parseImageTypes(undefined)).toBeUndefined();
	});

	test("an empty imageTypes value returns an empty list", () => {
		expect(parseImageTypes("")).toEqual([]);
	});

	test("a single kind returns that kind", () => {
		expect(parseImageTypes("poster")).toEqual(["poster"]);
	});

	test("every kind returns in input order", () => {
		expect(parseImageTypes("poster,backdrop,logo,thumbnail")).toEqual(["poster", "backdrop", "logo", "thumbnail"]);
	});

	test("spaces, empty segments and duplicates are normalized away", () => {
		expect(parseImageTypes(" poster , poster ,, backdrop ")).toEqual(["poster", "backdrop"]);
	});

	test("an unknown kind is refused with its validation code", () => {
		expect(() => parseImageTypes("poster,unknown")).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "validation.invalid_image_type",
				params: { imageType: "unknown" },
			}),
		);
	});

	test("a capitalized kind is refused as unknown", () => {
		expect(() => parseImageTypes("Poster")).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "validation.invalid_image_type",
				params: { imageType: "Poster" },
			}),
		);
	});
});

describe("getById", () => {
	test("the current title read returns the title row without the legacy details-view composite", async () => {
		await insertMetadata(db.client(), {
			id: "meta-reader",
			stableKey: "movie:meta-reader",
			title: "Current Title",
			type: "movie",
			releaseDate: "2026-01-01",
		});

		const row = await getById("meta-reader");

		expect(row.id).toBe("meta-reader");
		expect(row.title).toBe("Current Title");
		expect(Object.hasOwn(row, "specialsCount")).toBe(false);
		expect(Object.hasOwn(row, "userState")).toBe(false);
		expect(Object.hasOwn(row, "smartPlay")).toBe(false);
	});
});
