import { describe, expect, test } from "bun:test";
import { acceptsStaticEncoding } from "./web-static-encoding.utils";

describe("acceptsStaticEncoding", () => {
	test("accepts a single matching token", () => {
		expect(acceptsStaticEncoding("br", "br")).toBe(true);
		expect(acceptsStaticEncoding("gzip", "gzip")).toBe(true);
		expect(acceptsStaticEncoding("gzip", "br")).toBe(false);
	});

	test("accepts either token in a list", () => {
		expect(acceptsStaticEncoding("br, gzip", "br")).toBe(true);
		expect(acceptsStaticEncoding("br, gzip", "gzip")).toBe(true);
		expect(acceptsStaticEncoding("deflate", "gzip")).toBe(false);
	});

	test("refuses an encoding with q=0", () => {
		expect(acceptsStaticEncoding("br;q=0, gzip", "br")).toBe(false);
		expect(acceptsStaticEncoding("br;q=0, gzip", "gzip")).toBe(true);
		expect(acceptsStaticEncoding("br;q=0.5", "br")).toBe(true);
	});

	test("treats a wildcard as accepting every encoding", () => {
		expect(acceptsStaticEncoding("*", "br")).toBe(true);
		expect(acceptsStaticEncoding("gzip;q=0, *", "br")).toBe(true);
	});

	test("an explicit q=0 refusal wins over the wildcard", () => {
		expect(acceptsStaticEncoding("gzip;q=0, *", "gzip")).toBe(false);
		expect(acceptsStaticEncoding("*, gzip;q=0", "gzip")).toBe(false);
		expect(acceptsStaticEncoding("*;q=0", "br")).toBe(false);
	});

	test("refuses a missing header", () => {
		expect(acceptsStaticEncoding(null, "br")).toBe(false);
		expect(acceptsStaticEncoding("", "gzip")).toBe(false);
	});
});
