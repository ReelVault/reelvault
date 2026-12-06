import { describe, expect, test } from "bun:test";
import { mergeVary } from "./http-response.utils";

describe("mergeVary", () => {
	test("returns the required fields when no Vary is set", () => {
		expect(mergeVary(undefined, "Accept-Encoding")).toBe("Accept-Encoding");
	});

	test("returns the required fields when the existing value is empty", () => {
		expect(mergeVary("", "Accept-Encoding")).toBe("Accept-Encoding");
	});

	test("keeps the fields a middleware already set ahead of the required ones", () => {
		expect(mergeVary("Origin", "Accept-Encoding, Cookie")).toBe("Origin, Accept-Encoding, Cookie");
	});

	test("does not repeat a field that differs only in case", () => {
		expect(mergeVary("origin, Accept-Encoding", "Accept-Encoding")).toBe("origin, Accept-Encoding");
	});

	test("trims fields and skips empty parts", () => {
		expect(mergeVary(" Origin ,, ", "Accept-Encoding")).toBe("Origin, Accept-Encoding");
	});
});
