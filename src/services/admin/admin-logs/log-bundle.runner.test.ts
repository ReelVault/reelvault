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
