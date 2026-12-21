import { describe, expect, test } from "bun:test";

import { checkProperty, custom, stringOf } from "../../../tests/helpers/property.helper";
import { byteRangeResponse, contentRangeFor, parseByteRange } from "./http-range.utils";

describe("parseByteRange", () => {
	test("returns undefined when there is no header", () => {
		expect(parseByteRange(null, 100)).toBeUndefined();
		expect(parseByteRange("", 100)).toBeUndefined();
	});

	test("returns undefined for multi-range and non-bytes units (serve in full)", () => {
		expect(parseByteRange("bytes=0-1,5-9", 100)).toBeUndefined();
		expect(parseByteRange("items=0-9", 100)).toBeUndefined();
	});

	test("returns undefined when the header has characters around the range", () => {
		expect(parseByteRange("xbytes=0-1", 100)).toBeUndefined();
		expect(parseByteRange("bytes=0-1x", 100)).toBeUndefined();
	});

	test("parses start-end, open-ended and suffix forms", () => {
		expect(parseByteRange("bytes=10-19", 100)).toEqual({ start: 10, end: 19 });
		expect(parseByteRange("bytes=10-", 100)).toEqual({ start: 10, end: 99 });
		expect(parseByteRange("bytes=-7", 100)).toEqual({ start: 93, end: 99 });
		expect(parseByteRange("bytes=-999", 100)).toEqual({ start: 0, end: 99 });
	});

	test("clamps the end to the last byte", () => {
		expect(parseByteRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 });
	});

	test("accepts a single-byte range and a range over a one-byte resource", () => {
		expect(parseByteRange("bytes=5-5", 100)).toEqual({ start: 5, end: 5 });
		expect(parseByteRange("bytes=0-", 1)).toEqual({ start: 0, end: 0 });
	});

	test("marks unsatisfiable and malformed values as invalid", () => {
		expect(parseByteRange("bytes=100-", 100)).toBe("invalid");
		expect(parseByteRange("bytes=100-100", 100)).toBe("invalid");
		expect(parseByteRange("bytes=50-49", 100)).toBe("invalid");
		expect(parseByteRange("bytes=-0", 100)).toBe("invalid");
	});

	test("returns undefined for an empty resource", () => {
		expect(parseByteRange("bytes=0-", 0)).toBeUndefined();
	});
});

describe("parseByteRange properties", () => {
	const satisfiable = custom((random) => {
		const size = 1 + Math.floor(random() * 1_000_000);
		const start = Math.floor(random() * size);
		const end = start + Math.floor(random() * (size - start));

		return { size, start, end };
	});

	test("any satisfiable start-end and open-ended range stays inside the resource", () => {
		checkProperty(satisfiable, ({ size, start, end }) => {
			expect(parseByteRange(`bytes=${start}-${end}`, size)).toEqual({ start, end });
			expect(parseByteRange(`bytes=${start}-`, size)).toEqual({ start, end: size - 1 });
		});
	});

	test("a suffix range keeps the last N bytes and never exceeds the resource", () => {
		checkProperty(
			custom((random) => ({ size: 1 + Math.floor(random() * 1_000_000), suffix: 1 + Math.floor(random() * 2_000_000) })),
			({ size, suffix }) => {
				expect(parseByteRange(`bytes=-${suffix}`, size)).toEqual({ start: Math.max(0, size - suffix), end: size - 1 });
			},
		);
	});

	test("a range starting at or past the size is unsatisfiable", () => {
		checkProperty(
			custom((random) => ({ size: 1 + Math.floor(random() * 1_000_000), offset: Math.floor(random() * 1_000_000) })),
			({ size, offset }) => {
				expect(parseByteRange(`bytes=${size + offset}-`, size)).toBe("invalid");
			},
		);
	});

	test("every parsed range is ordered and inside [0, size)", () => {
		const digit = stringOf("0123456789", { maxLength: 15 });
		checkProperty(
			custom((random) => {
				const size = 1 + Math.floor(random() * 1_000_000);
				const first = digit.generate(random);
				const second = digit.generate(random);
				const form = Math.floor(random() * 3);
				let header = `bytes=-${second}`;
				if (form === 0) header = `bytes=${first}-${second}`;
				else if (form === 1) header = `bytes=${first}-`;

				return { size, header };
			}),
			({ size, header }) => {
				const range = parseByteRange(header, size);
				if (range === undefined || range === "invalid") return;

				expect(range.start).toBeGreaterThanOrEqual(0);
				expect(range.start).toBeLessThanOrEqual(range.end);
				expect(range.end).toBeLessThan(size);
				expect(contentRangeFor(range, size)).toBe(`bytes ${range.start}-${range.end}/${size}`);
			},
		);
	});

	test("surrounding whitespace does not change the parse", () => {
		checkProperty(
			custom((random) => {
				const size = 1 + Math.floor(random() * 10_000);
				const start = Math.floor(random() * size);
				const end = start + Math.floor(random() * (size - start));

				return { size, start, end };
			}),
			({ size, start, end }) => {
				expect(parseByteRange(`  bytes=${start}-${end}\t`, size)).toEqual({ start, end });
			},
		);
	});
});

describe("contentRangeFor", () => {
	test("formats the inclusive range with the total size", () => {
		expect(contentRangeFor({ start: 12, end: 23 }, 640)).toBe("bytes 12-23/640");
	});
});

describe("byteRangeResponse", () => {
	const blob = new Blob(["0123456789"]);
	const baseHeaders = { "Content-Type": "video/mp4" };

	test("returns undefined when the request has no range (serve in full)", () => {
		expect(byteRangeResponse(blob, null, baseHeaders)).toBeUndefined();
	});

	test("builds a 206 with the sliced body and Content-Range", async () => {
		const response = byteRangeResponse(blob, "bytes=2-4", baseHeaders);
		expect(response?.status).toBe(206);
		expect(response?.headers.get("Content-Range")).toBe("bytes 2-4/10");
		expect(await response?.text()).toBe("234");
	});

	test("builds a 416 for an unsatisfiable range", () => {
		const response = byteRangeResponse(blob, "bytes=99-", baseHeaders);
		expect(response?.status).toBe(416);
		expect(response?.headers.get("Content-Range")).toBe("bytes */10");
	});

	test("keeps the caller's base headers on the response", () => {
		const response = byteRangeResponse(blob, "bytes=0-0", baseHeaders);
		expect(response?.headers.get("Content-Type")).toBe("video/mp4");
	});

	test("serves the range when the If-Range entity-tag matches the current ETag", async () => {
		const response = byteRangeResponse(blob, "bytes=2-4", { ...baseHeaders, ETag: '"current"' }, '"current"');

		expect(response?.status).toBe(206);
		expect(await response?.text()).toBe("234");
	});

	test("ignores the range when the If-Range entity-tag is stale", () => {
		// A client resuming against a replaced file: 206 of the new bytes would corrupt it.
		const response = byteRangeResponse(blob, "bytes=0-9", { ...baseHeaders, ETag: '"new"' }, '"old"');

		expect(response).toBeUndefined();
	});

	test("ignores the range when If-Range is a weak validator", () => {
		expect(byteRangeResponse(blob, "bytes=0-9", { ...baseHeaders, ETag: '"current"' }, 'W/"current"')).toBeUndefined();
		expect(byteRangeResponse(blob, "bytes=0-9", { ...baseHeaders, ETag: 'W/"current"' }, '"current"')).toBeUndefined();
	});

	test("ignores the range when If-Range is a date or the response exposes no ETag", () => {
		expect(byteRangeResponse(blob, "bytes=0-9", { ...baseHeaders, ETag: '"current"' }, "Wed, 21 Oct 2015 07:28:00 GMT")).toBeUndefined();
		expect(byteRangeResponse(blob, "bytes=0-9", baseHeaders, '"current"')).toBeUndefined();
	});

	test("still answers 416 for an unsatisfiable range when If-Range matches", () => {
		const response = byteRangeResponse(blob, "bytes=99-", { ...baseHeaders, ETag: '"current"' }, '"current"');

		expect(response?.status).toBe(416);
	});
});
