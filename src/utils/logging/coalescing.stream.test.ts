import { expect, spyOn, test } from "bun:test";
import { Writable } from "node:stream";

import { checkPropertyAsync, custom } from "../../../tests/helpers/property.helper";
import { CoalescingStream } from "./coalescing.stream";

/** A target that records what reaches it. `flush` mirrors Bun's `process.stdout`, which carries a boolean there. */
function recordingTarget(flush: boolean | (() => Promise<void>)): { target: Writable & { flush: typeof flush }; written: string[] } {
	const written: string[] = [];
	const target = Object.assign(
		new Writable({
			write(chunk: Buffer, _encoding, callback) {
				written.push(chunk.toString());
				callback();
			},
		}),
		{ flush },
	);

	return { target, written };
}

test("drains to a stdout-like target whose flush is a boolean, so shutdown can flush the logs and exit", async () => {
	const { target, written } = recordingTarget(false);
	const stream = new CoalescingStream(target);

	stream.write("first line\n");
	stream.write("second line\n");
	await stream.drain();

	expect(written.join("")).toBe("first line\nsecond line\n");
});

test("drops lines beyond the pending bound while the target is stalled", async () => {
	const written: string[] = [];
	let heldCallback: ((error?: Error | null) => void) | undefined;
	let stalled = true;
	const target = new Writable({
		write(chunk: Buffer, _encoding, callback) {
			written.push(chunk.toString());
			if (stalled) {
				heldCallback = callback;

				return;
			}

			callback();
		},
	});
	const stream = new CoalescingStream(target);

	stream.write("first\n");
	await Bun.sleep(20);
	expect(written).toEqual(["first\n"]);

	// 32 chunks of 64 KiB: only the first 16 (1 MiB) may pend behind the stalled first batch.
	const chunks = Array.from({ length: 32 }, (_, index) => `${index}:`.padEnd(65536, "x"));
	for (const chunk of chunks) stream.write(chunk);

	stalled = false;
	heldCallback?.();
	await stream.drain();

	expect(written.join("")).toBe(["first\n", ...chunks.slice(0, 16)].join(""));
});

test("a failing target disables the sink instead of crashing the process", async () => {
	const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
	const target = new Writable({
		write(_chunk: Buffer, _encoding, callback) {
			callback(new Error("ENOSPC: no space left on device"));
		},
	});
	const stream = new CoalescingStream(target);

	try {
		stream.write("line-before-failure\n");
		await Bun.sleep(20);
		stream.write("line-after-failure\n");
		await stream.drain();

		expect(stream.destroyed).toBe(false);
		expect(consoleError).toHaveBeenCalledTimes(1);
	} finally {
		consoleError.mockRestore();
	}
});

test("drains and then flushes a file target that offers flush", async () => {
	const flushed: string[] = [];
	const { target, written } = recordingTarget(() => {
		flushed.push(written.join(""));

		return Promise.resolve();
	});
	const stream = new CoalescingStream(target);

	stream.write("line\n");
	await stream.drain();

	expect(flushed).toEqual(["line\n"]);
});

test("each drain flushes a function target once, after every line written before it", async () => {
	const CHARACTERS = ["a", "b", " ", "\n", "é", "ż", "😀", "{", "}"];

	await checkPropertyAsync(
		custom((random) => ({
			chunks: Array.from({ length: 1 + Math.floor(random() * 20) }, () =>
				Array.from({ length: 1 + Math.floor(random() * 8) }, () => CHARACTERS[Math.floor(random() * CHARACTERS.length)] ?? "a").join(""),
			),
			flushKind: Math.floor(random() * 3),
			drains: 1 + Math.floor(random() * 3),
		})),
		async ({ chunks, flushKind, drains }) => {
			const written: string[] = [];
			const flushed: string[] = [];
			let flush: boolean | (() => Promise<void>) | undefined;
			if (flushKind === 0) flush = false;
			else if (flushKind === 1) flush = undefined;
			else
				flush = () => {
					flushed.push(written.join(""));

					return Promise.resolve();
				};
			const target = new Writable({
				write(chunk: Buffer, _encoding, callback) {
					written.push(chunk.toString());
					callback();
				},
			});
			if (flush !== undefined) Object.assign(target, { flush });

			const stream = new CoalescingStream(target);
			const expectedFlushes: string[] = [];
			const perDrain = Math.ceil(chunks.length / drains);
			let consumed = 0;
			for (let index = 0; index < chunks.length; index++) {
				stream.write(chunks[index] ?? "");
				if ((index + 1) % perDrain === 0 || index === chunks.length - 1) {
					consumed = index + 1;
					await stream.drain();
					expectedFlushes.push(chunks.slice(0, consumed).join(""));
				}
			}

			expect(written.join("")).toBe(chunks.join(""));
			expect(flushed).toEqual(typeof flush === "function" ? expectedFlushes : []);
		},
		{ runs: 100, seed: 0x44524149 },
	);
});
