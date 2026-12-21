import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { streamMultipartFileToPath } from "./backup-upload.parser";

const BOUNDARY = "----reelvaultTestBoundary";
const CAP = 1024 * 1024;

function payload(length: number): Uint8Array {
	return Uint8Array.from({ length }, (_, index) => (index * 31 + 7) % 256);
}

function head(): Buffer {
	return Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="server.sqlite"\r\n\r\n`, "latin1");
}

function tail(): Buffer {
	return Buffer.from(`\r\n--${BOUNDARY}--\r\n`, "latin1");
}

function multipartBody(filePart: Uint8Array): Uint8Array {
	return Buffer.concat([head(), filePart, tail()]);
}

function requestFor(chunks: Uint8Array[]): Request {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});

	return new Request("http://localhost/upload", {
		method: "POST",
		headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
		body,
	});
}

/** One-byte chunks plus empty ones, so every split point inside the multipart delimiters is exercised. */
function oneByteChunksWithEmptyOnes(body: Uint8Array): Uint8Array[] {
	const chunks: Uint8Array[] = [];
	for (let index = 0; index < body.length; index++) {
		if (index % 5 === 0) chunks.push(new Uint8Array(0));
		chunks.push(body.subarray(index, index + 1));
	}
	chunks.push(new Uint8Array(0));

	return chunks;
}

let fixtureDir: string;
let destination: string;

beforeEach(async () => {
	fixtureDir = await mkdtemp(join(tmpdir(), "reelvault-backup-parser-test-"));
	destination = join(fixtureDir, "upload.bin");
});

afterEach(async () => {
	await rm(fixtureDir, { recursive: true, force: true });
});

describe("streamMultipartFileToPath", () => {
	it("writes exactly the file part when chunks split the multipart delimiters and include empty chunks", async () => {
		const filePart = payload(2048);
		const chunks = oneByteChunksWithEmptyOnes(multipartBody(filePart));

		const result = await streamMultipartFileToPath(requestFor(chunks), destination, CAP);

		expect(await readFile(destination)).toEqual(Buffer.from(filePart));
		expect(result.bytes).toBe(filePart.length);
	});

	it("accepts a file part exactly at the cap", async () => {
		const filePart = payload(10_000);

		const result = await streamMultipartFileToPath(requestFor([multipartBody(filePart)]), destination, filePart.length);

		expect(await readFile(destination)).toEqual(Buffer.from(filePart));
		expect(result.bytes).toBe(filePart.length);
	});

	it("refuses a chunk larger than the file cap", async () => {
		const oversized = multipartBody(payload(20_000));

		await expect(streamMultipartFileToPath(requestFor([oversized]), destination, 10_000)).rejects.toMatchObject({
			code: "validation.payload_too_large",
		});
	});

	it("passes the uploaded chunk to Buffer.concat as a view of the source bytes instead of copying it", async () => {
		const filePart = payload(2048);
		const chunk1 = Buffer.concat([head(), filePart.subarray(0, 1000)]);
		// A view with a non-zero byteOffset: a copy would lose the backing buffer and the offset.
		const backing = new Uint8Array(4096);
		const chunk2 = backing.subarray(64, 64 + (filePart.length - 1000) + tail().length);
		chunk2.set(filePart.subarray(1000));
		chunk2.set(tail(), filePart.length - 1000);
		const originalConcat = Buffer.concat;
		const concatInputs: Uint8Array[][] = [];
		Buffer.concat = (list: readonly Uint8Array[], totalLength?: number) => {
			concatInputs.push([...list]);

			return originalConcat(list, totalLength);
		};
		try {
			await streamMultipartFileToPath(requestFor([chunk1, chunk2]), destination, CAP);
		} finally {
			Buffer.concat = originalConcat;
		}
		const forwarded = concatInputs.find(
			(list) => list.length === 2 && list[1]?.byteLength === chunk2.byteLength && list[1].every((byte, index) => byte === chunk2[index]),
		);
		const forwardedChunk = forwarded?.[1];
		if (!forwardedChunk) throw new Error("the second chunk never reached Buffer.concat");

		expect(forwardedChunk.buffer).toBe(backing.buffer);
		expect(forwardedChunk.byteOffset).toBe(64);
	});
});
