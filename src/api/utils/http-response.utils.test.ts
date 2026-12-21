import { describe, expect, test } from "bun:test";

import { headersFromRecord, mergeVary } from "./http-response.utils";

describe("headersFromRecord", () => {
	test("carries only the string-valued entries of a headers record", () => {
		const headers = headersFromRecord({
			"access-control-allow-origin": "*",
			vary: "Origin",
			"x-empty": "",
			"x-missing": undefined,
			status: 200,
			"x-flag": true,
			"x-list": ["a"],
			"x-null": null,
		});

		expect(headers.get("access-control-allow-origin")).toBe("*");
		expect(headers.get("vary")).toBe("Origin");
		expect(headers.get("x-empty")).toBe("");
		expect(headers.get("x-missing")).toBeNull();
		expect(headers.get("status")).toBeNull();
		expect(headers.get("x-flag")).toBeNull();
		expect(headers.get("x-list")).toBeNull();
		expect(headers.get("x-null")).toBeNull();
	});

	test("returns no headers for an empty record", () => {
		expect([...headersFromRecord({}).keys()]).toEqual([]);
	});
});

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
