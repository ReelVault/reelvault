import { expect, test } from "bun:test";

import { unzipSync } from "fflate";

import { zipLogEntries } from "./log-bundle.runner";

const LINES = new TextEncoder().encode("line one\nline two\nline three\n");

test("compresses log entries on a worker so the event loop keeps ticking", async () => {
	let eventLoopRan = false;
	setTimeout(() => {
		eventLoopRan = true;
	}, 0);

	const zipped = await zipLogEntries({ "reelvault.log": new Uint8Array(LINES) });

	expect(unzipSync(zipped)["reelvault.log"]).toEqual(LINES);
	expect(eventLoopRan).toBe(true);
});

test("stops compressing when the caller aborts", async () => {
	const controller = new AbortController();
	controller.abort();

	await expect(zipLogEntries({ "reelvault.log": new Uint8Array(LINES) }, controller.signal)).rejects.toMatchObject({
		name: "CancellationError",
	});
});

test("detaches the transferred log buffers in the caller and zips their exact bytes", async () => {
	const bytes = new Uint8Array(LINES);

	const zipped = await zipLogEntries({ "reelvault.log": bytes });

	expect(bytes.buffer.byteLength).toBe(0);
	expect(unzipSync(zipped)["reelvault.log"]).toEqual(LINES);
});

/**
 * The Unix mode in the first central-directory entry's external attributes:
 * Bun's native zip writer records 0o644 for an in-memory entry, fflate records
 * none. Pins the native writer - restoring fflate in the worker leaves this 0.
 */
function firstEntryMode(zip: Uint8Array): number {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	// No archive comment is written, so the end-of-central-directory record is the last 22 bytes.
	const centralDirectory = view.getUint32(zip.byteLength - 22 + 16, true);

	return view.getUint32(centralDirectory + 38, true) >>> 16;
}

test("archives entries as Unix regular files through the native zip writer", async () => {
	const zipped = await zipLogEntries({ "reelvault.log": new Uint8Array(LINES) });

	expect(firstEntryMode(zipped)).toBe(0o100644);
});
