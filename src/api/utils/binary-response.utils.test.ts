import { describe, expect, test } from "bun:test";
import { attachmentResponse, binaryFileResponse } from "./binary-response.utils";

function file(size: number, lastModified = 1_700_000_000_000): File {
	const body = new Uint8Array(size);

	return new File([body], "poster.jpg", { type: "image/webp", lastModified });
}

const CACHE_CONTROL = "public, max-age=3600";
const ETAG = `"1234-1700000000000"`;

describe("binaryFileResponse", () => {
	test("returns 200 with the etag, content type and cache headers", async () => {
		const response = binaryFileResponse(file(1_234), "image/webp", CACHE_CONTROL, null);

		expect(response.status).toBe(200);
		expect(response.headers.get("ETag")).toBe(ETAG);
		expect(response.headers.get("Content-Type")).toBe("image/webp");
		expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
		expect(response.headers.get("Vary")).toBe("Accept-Encoding");
		expect((await response.arrayBuffer()).byteLength).toBe(1_234);
	});

	test("answers 304 with an empty body when If-None-Match matches", async () => {
		const response = binaryFileResponse(file(1_234), "image/webp", CACHE_CONTROL, ETAG);

		expect(response.status).toBe(304);
		expect(response.headers.get("ETag")).toBe(ETAG);
		expect((await response.arrayBuffer()).byteLength).toBe(0);
	});

	test("merges extra headers without letting them override the binary headers", () => {
		const response = binaryFileResponse(file(1_234), "image/webp", CACHE_CONTROL, null, {
			headers: { "access-control-allow-origin": "*", "cache-control": "public, max-age=1" },
		});

		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(response.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
		expect(response.headers.get("ETag")).toBe(ETAG);
	});

	test("returns 200 when the validator does not match", () => {
		expect(binaryFileResponse(file(1_234), "image/webp", CACHE_CONTROL, `"999-1"`).status).toBe(200);
	});

	test("omits the etag for empty files and never 304s them", () => {
		const response = binaryFileResponse(file(0), "image/webp", CACHE_CONTROL, ETAG);
		expect(response.status).toBe(200);
		expect(response.headers.get("ETag")).toBe(null);
	});

	test("sends the supplied strong validator and Last-Modified of an immutable variant", () => {
		const response = binaryFileResponse(file(1_234), "image/webp", CACHE_CONTROL, null, {
			etag: '"a1b2c3d4"',
			lastModifiedMs: 1_700_000_000_000,
		});

		expect(response.headers.get("ETag")).toBe('"a1b2c3d4"');
		expect(response.headers.get("Last-Modified")).toBe("Tue, 14 Nov 2023 22:13:20 GMT");
		expect(response.status).toBe(200);
	});

	test("answers 304 to an If-None-Match carrying the immutable variant validator", () => {
		const response = binaryFileResponse(file(1_234), "image/webp", CACHE_CONTROL, '"a1b2c3d4"', {
			etag: '"a1b2c3d4"',
			lastModifiedMs: 1_700_000_000_000,
		});

		expect(response.status).toBe(304);
		expect(response.headers.get("ETag")).toBe('"a1b2c3d4"');
	});

	test("answers 304 to an If-Modified-Since at or after the variant timestamp", () => {
		const response = binaryFileResponse(file(1_234), "image/webp", CACHE_CONTROL, null, {
			lastModifiedMs: 1_700_000_000_000,
			ifModifiedSince: "Tue, 14 Nov 2023 22:13:20 GMT",
		});

		expect(response.status).toBe(304);
		expect(response.headers.get("Last-Modified")).toBe("Tue, 14 Nov 2023 22:13:20 GMT");
	});

	test("ignores If-Modified-Since when If-None-Match does not match", () => {
		const response = binaryFileResponse(file(1_234), "image/webp", CACHE_CONTROL, '"stale"', {
			lastModifiedMs: 1_700_000_000_000,
			ifModifiedSince: "Wed, 15 Nov 2023 22:13:20 GMT",
		});

		expect(response.status).toBe(200);
	});

	test("keeps Origin in Vary when the headers already carry it", () => {
		const response = binaryFileResponse(file(1_234), "image/webp", CACHE_CONTROL, null, {
			headers: { vary: "Origin" },
		});

		expect(response.headers.get("Vary")).toBe("Origin, Accept-Encoding");
	});
});

test("a quote, a backslash and a line break in a filename cannot break out of the Content-Disposition value", () => {
	const response = attachmentResponse("body", { filename: 'a"b\\c\r\nSet-Cookie: x=1.zip', contentType: "application/zip" });

	expect(response.headers.get("content-disposition")).toBe(String.raw`attachment; filename="a\"b\\cSet-Cookie: x=1.zip"`);
});
