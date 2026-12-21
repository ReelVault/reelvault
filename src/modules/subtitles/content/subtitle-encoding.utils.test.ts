import { describe, expect, test } from "bun:test";

import { decodeSubtitleBytes } from "./subtitle-encoding.utils";

const UTF8 = new TextEncoder();

/** Fixture builder: a string as UTF-16 bytes in the requested order (the decoder under test is never used). */
function utf16Bytes(text: string, littleEndian: boolean): number[] {
	const bytes: number[] = [];
	for (let index = 0; index < text.length; index++) {
		const unit = text.charCodeAt(index);
		if (littleEndian) bytes.push(unit & 0xff, unit >> 8);
		else bytes.push(unit >> 8, unit & 0xff);
	}

	return bytes;
}

function bytes(values: readonly number[]): Uint8Array {
	return new Uint8Array(values);
}

describe("decodeSubtitleBytes", () => {
	test("decodes BOM-less UTF-8 and strips a UTF-8 BOM", async () => {
		expect(await decodeSubtitleBytes(UTF8.encode("1\n00:00:01,000 --> 00:00:02,000\nhéllo 🎬\n"))).toBe(
			"1\n00:00:01,000 --> 00:00:02,000\nhéllo 🎬\n",
		);
		expect(await decodeSubtitleBytes(bytes([0xef, 0xbb, 0xbf, ...UTF8.encode("héllo")]))).toBe("héllo");
	});

	test("decodes UTF-16 with a BOM in either byte order and strips the BOM", async () => {
		expect(await decodeSubtitleBytes(bytes([0xff, 0xfe, ...utf16Bytes("Hi 你", true)]))).toBe("Hi 你");
		expect(await decodeSubtitleBytes(bytes([0xfe, 0xff, ...utf16Bytes("Hi 你", false)]))).toBe("Hi 你");
	});

	test("keeps a UTF-16 BOM authoritative when the body has no ASCII head to detect", async () => {
		const text = "你好".repeat(2_000);

		expect(await decodeSubtitleBytes(bytes([0xff, 0xfe, ...utf16Bytes(text, true)]))).toBe(text);
		expect(await decodeSubtitleBytes(bytes([0xfe, 0xff, ...utf16Bytes(text, false)]))).toBe(text);
	});

	test("detects BOM-less UTF-16 from the NUL pattern of an ASCII head", async () => {
		expect(await decodeSubtitleBytes(bytes(utf16Bytes("WEBVTT\n", true)))).toBe("WEBVTT\n");
		expect(await decodeSubtitleBytes(bytes(utf16Bytes("WEBVTT\n", false)))).toBe("WEBVTT\n");
	});

	test("detects BOM-less UTF-16 when CJK dialogue dominates the NUL ratio", async () => {
		const text = `WEBVTT\n00:00:01,000 --> 00:00:02,000\n${"你".repeat(3_000)}`;

		expect(await decodeSubtitleBytes(bytes(utf16Bytes(text, true)))).toBe(text);
		expect(await decodeSubtitleBytes(bytes(utf16Bytes(text, false)))).toBe(text);
	});

	test("reads a legacy single-byte file as windows-1252 when it is not valid UTF-8", async () => {
		expect(await decodeSubtitleBytes(bytes([0x63, 0x61, 0x66, 0xe9, 0x20, 0x80]))).toBe("café €");
	});

	test("keeps a multi-byte character split across decode chunks", async () => {
		// 200k three-byte characters is far past one chunk, and 64 KiB is not a multiple of 3,
		// so chunk boundaries land inside a character.
		const text = "€".repeat(200_000);

		expect(await decodeSubtitleBytes(UTF8.encode(text))).toBe(text);
	});

	test("decodes an empty file as empty text", async () => {
		expect(await decodeSubtitleBytes(bytes([]))).toBe("");
	});

	test("hands the event loop back while decoding a large legacy file", async () => {
		const text = "é".repeat(4 * 1024 * 1024);
		const legacy = new Uint8Array(4 * 1024 * 1024).fill(0xe9);

		// Every macrotask the decode lets run counts one turn: a decode that never yields
		// leaves the counter at its first tick no matter how long it held the loop.
		let turns = 0;
		let running = true;
		const tick = () => {
			turns++;
			if (running) setImmediate(tick);
		};
		setImmediate(tick);

		const decoded = await decodeSubtitleBytes(legacy);
		running = false;

		expect(decoded).toBe(text);
		expect(turns).toBeGreaterThan(1);
	});
});
