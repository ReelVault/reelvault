import { type FileHandle, open } from "node:fs/promises";

import { MULTIPART_FORM_OVERHEAD_BYTES } from "@/config/server/server.constants";
import { DomainError } from "@/utils/errors/domain.errors";

/**
 * Streams one `file` part of a multipart/form-data body straight to disk.
 * Only multipart framing (headers and the boundary window) stays in memory; the
 * file bytes are written chunk by chunk, so a multi-gigabyte backup never sits
 * in the heap. The file part is bounded by `maxBytes`; the whole body may add at
 * most {@link MULTIPART_FORM_OVERHEAD_BYTES} of multipart framing.
 */

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_BOUNDARY_LENGTH = 70;
const BOUNDARY_PATTERN = /boundary=(?:"([^"]+)"|([^;\s]+))/i;
const DISPOSITION_NAME_PATTERN = /(?:^|;)\s*name=(?:"([^"]*)"|([^;]*))/i;
const HEADER_END = Buffer.from("\r\n\r\n", "latin1");
const CRLF = "\r\n";
const CLOSING_BOUNDARY = "--";

function invalidMultipart(): DomainError {
	return new DomainError("validation", "Expected a multipart form with one file field named file", {
		code: "validation.invalid_request",
	});
}

function tooLarge(limitBytes: number, receivedBytes: number): DomainError {
	return new DomainError("payload_too_large", `Backup upload exceeds the ${limitBytes}-byte limit`, {
		code: "validation.payload_too_large",
		params: { limitBytes, receivedBytes },
	});
}

/**
 * Longest suffix of `buffer` that is a prefix of `delimiter`: the only bytes a later
 * chunk can complete into a delimiter. Everything before it is safe to emit now.
 */
function delimiterPrefixLength(buffer: Buffer, delimiter: Buffer): number {
	const limit = Math.min(buffer.length, delimiter.length - 1);
	for (let start = buffer.length - limit; start < buffer.length; start++) {
		if (buffer[start] !== delimiter[0]) continue;
		const length = buffer.length - start;
		if (length > 1 && buffer[start + 1] !== delimiter[1]) continue;
		if (buffer.compare(delimiter, 0, length, start, buffer.length) === 0) return length;
	}

	return 0;
}

function hasControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x20 || code === 0x7f) return true;
	}

	return false;
}

/** Extracts the multipart boundary token; refuses a missing, oversized or control-character boundary. */
function multipartBoundary(contentType: string | null): string {
	if (!contentType) throw invalidMultipart();
	const match = BOUNDARY_PATTERN.exec(contentType);
	const boundary = match?.[1] ?? match?.[2] ?? "";
	if (boundary.length === 0 || boundary.length > MAX_BOUNDARY_LENGTH || hasControlCharacter(boundary)) {
		throw invalidMultipart();
	}

	return boundary;
}

function partName(headerBlock: string): string | null {
	for (const line of headerBlock.split(CRLF)) {
		if (!line.toLowerCase().startsWith("content-disposition:")) continue;
		const match = DISPOSITION_NAME_PATTERN.exec(line);
		const name = match?.[1] ?? match?.[2]?.trim();

		return name && name.length > 0 ? name : null;
	}

	return null;
}

type ParserState = "preamble" | "headers" | "file" | "discard" | "afterBoundary" | "done";

class MultipartFileParser {
	readonly #startDelimiter: Buffer;
	readonly #bodyDelimiter: Buffer;
	readonly #file: FileHandle;
	readonly #maxBytes: number;
	#state: ParserState = "preamble";
	#buffer: Buffer = Buffer.alloc(0);
	#sawFile = false;
	#fileBytes = 0;

	constructor(boundary: string, file: FileHandle, maxBytes: number) {
		this.#startDelimiter = Buffer.from(`--${boundary}`, "latin1");
		this.#bodyDelimiter = Buffer.from(`\r\n--${boundary}`, "latin1");
		this.#file = file;
		this.#maxBytes = maxBytes;
	}

	get done(): boolean {
		return this.#state === "done";
	}

	get bytes(): number {
		return this.#fileBytes;
	}

	async push(chunk: Buffer): Promise<void> {
		this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
		while (await this.#advance()) {
			// keep consuming buffered bytes until the parser needs more input
		}
	}

	finish(): void {
		if (this.#state === "afterBoundary" && this.#buffer.length < 2) throw invalidMultipart();
		if (this.#state !== "done" || !this.#sawFile) throw invalidMultipart();
	}

	async #advance(): Promise<boolean> {
		if (this.#state === "done") return false;
		if (this.#state === "preamble") return this.#advancePreamble();
		if (this.#state === "headers") return this.#advanceHeaders();
		if (this.#state === "afterBoundary") return this.#advanceAfterBoundary();

		return await this.#advancePart();
	}

	#advancePreamble(): boolean {
		const index = this.#buffer.indexOf(this.#startDelimiter);
		if (index === -1) {
			if (this.#buffer.length > this.#startDelimiter.length) {
				this.#buffer = this.#buffer.subarray(this.#buffer.length - this.#startDelimiter.length);
			}

			return false;
		}
		if (index > 0 && this.#buffer.subarray(0, index).toString("latin1") !== CRLF) throw invalidMultipart();
		const after = index + this.#startDelimiter.length;
		if (this.#buffer.length < after + 2) {
			this.#buffer = this.#buffer.subarray(index);

			return false;
		}
		const tail = this.#buffer.subarray(after, after + 2).toString("latin1");
		if (tail === CLOSING_BOUNDARY) {
			this.#buffer = this.#buffer.subarray(after + 2);
			this.#state = "done";

			return false;
		}
		if (tail !== CRLF) throw invalidMultipart();
		this.#buffer = this.#buffer.subarray(after + 2);
		this.#state = "headers";

		return true;
	}

	#advanceHeaders(): boolean {
		const headerEnd = this.#buffer.indexOf(HEADER_END);
		if (headerEnd === -1) {
			if (this.#buffer.length > MAX_HEADER_BYTES) throw invalidMultipart();

			return false;
		}
		if (headerEnd > MAX_HEADER_BYTES) throw invalidMultipart();
		const headerBlock = this.#buffer.subarray(0, headerEnd).toString("utf8");
		this.#buffer = this.#buffer.subarray(headerEnd + HEADER_END.length);
		const isFile = partName(headerBlock) === "file";
		if (isFile) {
			if (this.#sawFile) throw invalidMultipart();
			this.#sawFile = true;
		}
		this.#state = isFile ? "file" : "discard";

		return true;
	}

	async #advancePart(): Promise<boolean> {
		const index = this.#buffer.indexOf(this.#bodyDelimiter);
		if (index === -1) {
			const keep = delimiterPrefixLength(this.#buffer, this.#bodyDelimiter);
			const emitLength = this.#buffer.length - keep;
			if (this.#state === "file") await this.#writePart(this.#buffer.subarray(0, emitLength));
			this.#buffer = this.#buffer.subarray(emitLength);

			return false;
		}
		if (this.#state === "file") await this.#writePart(this.#buffer.subarray(0, index));
		this.#buffer = this.#buffer.subarray(index + this.#bodyDelimiter.length);
		this.#state = "afterBoundary";

		return true;
	}

	#advanceAfterBoundary(): boolean {
		if (this.#buffer.length < 2) return false;
		const tail = this.#buffer.subarray(0, 2).toString("latin1");
		if (tail === CLOSING_BOUNDARY) {
			this.#buffer = this.#buffer.subarray(2);
			this.#state = "done";

			return false;
		}
		if (tail !== CRLF) throw invalidMultipart();
		this.#buffer = this.#buffer.subarray(2);
		this.#state = "headers";

		return true;
	}

	async #writePart(chunk: Buffer): Promise<void> {
		if (chunk.length === 0) return;

		this.#fileBytes += chunk.length;
		if (this.#fileBytes > this.#maxBytes) throw tooLarge(this.#maxBytes, this.#fileBytes);
		await this.#file.write(chunk);
	}
}

async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
	try {
		await reader.cancel();
	} catch {
		// The request stream closed on its own after the closing boundary.
	}
}

export async function streamMultipartFileToPath(request: Request, destinationPath: string, maxBytes: number): Promise<{ bytes: number }> {
	const boundary = multipartBoundary(request.headers.get("content-type"));
	if (!request.body) throw invalidMultipart();

	const file = await open(destinationPath, "w", 0o600);
	const parser = new MultipartFileParser(boundary, file, maxBytes);
	const maxBodyBytes = maxBytes + MULTIPART_FORM_OVERHEAD_BYTES;
	let totalBytes = 0;
	try {
		const reader = request.body.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value.length === 0) continue;

				totalBytes += value.length;
				if (totalBytes > maxBodyBytes) throw tooLarge(maxBytes, totalBytes);
				// A view, not a copy: the request-body stream hands over fresh chunks and never reuses their memory, so the parser may retain them.
				await parser.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
				if (parser.done) {
					await cancelReader(reader);
					break;
				}
			}
		} finally {
			reader.releaseLock();
		}
		parser.finish();

		return { bytes: parser.bytes };
	} finally {
		await file.close();
	}
}
