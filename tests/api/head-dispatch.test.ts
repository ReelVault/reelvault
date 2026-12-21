/**
 * Pins the Elysia HEAD-dispatch patch (patches/elysia@1.4.34.patch): on a dynamic
 * path the automatic HEAD wrapper re-dispatches to the GET route even when an
 * explicit HEAD route exists, so the HEAD route never ran and the GET body was
 * drained just to compute Content-Length.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Elysia } from "elysia";

const FILE_BYTES = 4 * 1024 * 1024;
const FILE_HEADERS = {
	"content-type": "application/octet-stream",
	"cache-control": "public, max-age=60",
	vary: "Accept-Encoding",
	etag: '"elysia-head-pin"',
	"content-length": String(FILE_BYTES),
};

let root: string;
let filePath: string;

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "elysia-head-patch-"));
	filePath = join(root, "payload.bin");
	await Bun.write(filePath, new Uint8Array(FILE_BYTES));
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

/** A dynamic file route whose GET body counts every byte pulled, plus an explicit HEAD route. */
function makeFileApp() {
	const file = Bun.file(filePath);
	const runs = { get: 0, head: 0, pulled: 0 };

	const app = new Elysia()
		.get("/file/:id", () => {
			runs.get++;
			const counted = file.stream().pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, controller) {
						runs.pulled += chunk.byteLength;
						controller.enqueue(chunk);
					},
				}),
			);

			return new Response(counted, { headers: FILE_HEADERS });
		})
		.head("/file/:id", () => {
			runs.head++;
			return new Response(null, { headers: FILE_HEADERS });
		});

	return { app, runs };
}

describe("explicit HEAD route on a dynamic path", () => {
	test("runs the HEAD handler and pulls no body bytes", async () => {
		const { app, runs } = makeFileApp();

		const response = await app.handle(new Request("http://localhost/file/1", { method: "HEAD" }));

		expect(response.status).toBe(200);
		expect(response.headers.get("etag")).toBe(FILE_HEADERS.etag);
		expect(response.headers.get("cache-control")).toBe(FILE_HEADERS["cache-control"]);
		expect(response.headers.get("vary")).toBe(FILE_HEADERS.vary);
		expect(response.headers.get("content-length")).toBe(String(FILE_BYTES));
		expect((await response.arrayBuffer()).byteLength).toBe(0);
		expect(runs).toEqual({ get: 0, head: 1, pulled: 0 });
	});

	test("describes the same representation the GET route serves", async () => {
		const { app, runs } = makeFileApp();

		const head = await app.handle(new Request("http://localhost/file/1", { method: "HEAD" }));
		const get = await app.handle(new Request("http://localhost/file/1"));

		expect(get.status).toBe(head.status);
		for (const name of ["etag", "cache-control", "vary", "content-type", "content-length"]) {
			expect(get.headers.get(name)).toBe(head.headers.get(name));
		}
		expect((await get.arrayBuffer()).byteLength).toBe(FILE_BYTES);
		expect(runs).toEqual({ get: 1, head: 1, pulled: FILE_BYTES });
	});
});

describe("automatic HEAD fallback", () => {
	test("still runs GET and strips the body when no HEAD route exists", async () => {
		let getRuns = 0;
		const app = new Elysia().get("/auto/:id", () => {
			getRuns++;
			return new Response("a".repeat(2048), { headers: { "x-get": "1" } });
		});

		const response = await app.handle(new Request("http://localhost/auto/1", { method: "HEAD" }));

		expect(response.status).toBe(200);
		expect(response.headers.get("content-length")).toBe("2048");
		expect(response.headers.get("x-get")).toBe("1");
		expect((await response.arrayBuffer()).byteLength).toBe(0);
		expect(getRuns).toBe(1);
	});
});

describe("automatic HEAD content-length by status", () => {
	const BODY = "a".repeat(2048);
	const RANGE_BODY = "0123456789abcdef";
	/**
	 * The status matrix: the length a HEAD must report for each GET answer.
	 * 304 carries none (RFC 9110 8.6 forbids it unless it equals the 200
	 * length); 416 has an empty body, so its length is 0.
	 */
	const MATRIX: Array<{ status: number; answer: () => Response; contentLength: string | null }> = [
		{ status: 200, answer: () => new Response(BODY), contentLength: String(BODY.length) },
		{
			status: 304,
			answer: () => new Response(null, { status: 304, headers: { etag: '"matrix-304"' } }),
			contentLength: null,
		},
		{
			status: 206,
			answer: () => new Response(RANGE_BODY, { status: 206, headers: { "content-range": "bytes 0-15/32" } }),
			contentLength: String(RANGE_BODY.length),
		},
		{
			status: 416,
			answer: () => new Response(null, { status: 416, headers: { "content-range": "bytes */32" } }),
			contentLength: "0",
		},
	];

	/** Every status on a static path and on a dynamic one, so both patched HEAD wrappers are exercised. */
	function makeMatrixApp() {
		const app = new Elysia();
		const answers = new Map(MATRIX.map(({ status, answer }) => [status, answer]));
		for (const { status, answer } of MATRIX) app.get(`/matrix/static/${status}`, answer);
		app.get("/matrix/dynamic/:code", ({ params }) => answers.get(Number(params.code))?.() ?? new Response(null, { status: 404 }));

		return app;
	}

	for (const { status, contentLength } of MATRIX) {
		const lengthLabel = contentLength === null ? "no content-length" : `content-length ${contentLength}`;
		test(`HEAD on a ${status} GET carries ${lengthLabel}`, async () => {
			const app = makeMatrixApp();
			const observed: Array<{ path: string; status: number; contentLength: string | null; bodyBytes: number }> = [];

			for (const path of [`/matrix/static/${status}`, `/matrix/dynamic/${status}`]) {
				const response = await app.handle(new Request(`http://localhost${path}`, { method: "HEAD" }));

				observed.push({
					path,
					status: response.status,
					contentLength: response.headers.get("content-length"),
					bodyBytes: (await response.arrayBuffer()).byteLength,
				});
			}

			expect(observed).toEqual([
				{ path: `/matrix/static/${status}`, status, contentLength, bodyBytes: 0 },
				{ path: `/matrix/dynamic/${status}`, status, contentLength, bodyBytes: 0 },
			]);
		});
	}
});
