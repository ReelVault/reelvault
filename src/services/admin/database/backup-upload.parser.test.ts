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

	it("writes large upload chunks without copying them through Buffer.concat", async () => {
		const chunkSize = 64 * 1024;
		// 0x41 ('A') can never start the delimiter, so no upload chunk needs to be retained and re-copied.
		const filePart = Buffer.alloc(chunkSize * 4, 0x41);
		const body = multipartBody(filePart);
		const chunks: Uint8Array[] = [];
		for (let offset = 0; offset < body.length; offset += chunkSize) chunks.push(body.subarray(offset, offset + chunkSize));

		const originalConcat = Buffer.concat;
		let copiedBytes = 0;
		Buffer.concat = (list: readonly Uint8Array[], totalLength?: number) => {
			copiedBytes += totalLength ?? list.reduce((sum, item) => sum + item.length, 0);

			return originalConcat(list, totalLength);
		};
		try {
			const result = await streamMultipartFileToPath(requestFor(chunks), destination, CAP);
			expect(result.bytes).toBe(filePart.length);
		} finally {
			Buffer.concat = originalConcat;
		}

		expect(await readFile(destination)).toEqual(filePart);
		expect(copiedBytes).toBe(0);
	});
});
