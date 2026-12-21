import { describe, expect, test } from "bun:test";

import { waitFor } from "../../../../tests/helpers/wait.helper";
import { PluginWorkerStreamChannel } from "./plugin-worker.stream";
import type { PluginWorkerStreamMessage } from "./plugin-worker.types";

/** A pair of channels wired like two threads: each post is delivered to the peer on a microtask. */
function createChannelPair(): { sender: PluginWorkerStreamChannel; receiver: PluginWorkerStreamChannel } {
	const pair: { sender?: PluginWorkerStreamChannel; receiver?: PluginWorkerStreamChannel } = {};
	const sender = new PluginWorkerStreamChannel((message) => queueMicrotask(() => pair.receiver?.handleMessage(message)));
	const receiver = new PluginWorkerStreamChannel((message) => queueMicrotask(() => pair.sender?.handleMessage(message)));
	pair.sender = sender;
	pair.receiver = receiver;

	return { sender, receiver };
}

async function* chunksOf(chunks: Uint8Array[], reads?: { count: number }): AsyncIterable<Uint8Array> {
	for (const chunk of chunks) {
		if (reads) reads.count += 1;
		yield chunk;
	}
}

function text(chunk: Uint8Array): string {
	return new TextDecoder().decode(chunk);
}

describe("plugin worker stream channel", () => {
	test("yields the identical bytes the producer wrote", async () => {
		const { sender, receiver } = createChannelPair();
		const source = [new TextEncoder().encode("first "), new TextEncoder().encode("second "), new TextEncoder().encode("third")];
		const stream = receiver.receiveStream(sender.sendStream(chunksOf(source)));

		const received: string[] = [];
		for await (const chunk of stream) received.push(text(chunk));

		expect(received).toEqual(["first ", "second ", "third"]);
	});

	test("reads exactly one chunk per pull, never ahead of the consumer", async () => {
		const { sender, receiver } = createChannelPair();
		const reads = { count: 0 };
		const stream = receiver.receiveStream(sender.sendStream(chunksOf([new Uint8Array([1]), new Uint8Array([2])], reads)));
		const iterator = stream[Symbol.asyncIterator]();

		const first = await iterator.next();
		expect(first.value).toEqual(new Uint8Array([1]));
		expect(reads.count).toBe(1);

		const second = await iterator.next();
		expect(second.value).toEqual(new Uint8Array([2]));
		expect(reads.count).toBe(2);
	});

	test("propagates a producer failure to the consumer", async () => {
		const { sender, receiver } = createChannelPair();
		async function* failing(): AsyncIterable<Uint8Array> {
			yield new Uint8Array([7]);
			throw new Error("producer exploded");
		}
		const iterator = receiver.receiveStream(sender.sendStream(failing()))[Symbol.asyncIterator]();

		await expect(iterator.next()).resolves.toEqual({ done: false, value: new Uint8Array([7]) });
		await expect(iterator.next()).rejects.toThrow("producer exploded");
	});

	test("fails a waiting consumer when the channel closes", async () => {
		const { sender, receiver } = createChannelPair();
		const pendingPull = Promise.withResolvers<IteratorResult<Uint8Array>>();
		const never: AsyncIterable<Uint8Array> = { [Symbol.asyncIterator]: () => ({ next: () => pendingPull.promise }) };
		const iterator = receiver.receiveStream(sender.sendStream(never))[Symbol.asyncIterator]();
		const waiting = iterator.next();

		receiver.close(new Error("worker terminated"));

		await expect(waiting).rejects.toThrow("worker terminated");
	});

	test("keeps queued pulls ordered when a read is already running", async () => {
		const { sender, receiver } = createChannelPair();
		const stream = receiver.receiveStream(sender.sendStream(chunksOf([new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])])));
		const iterator = stream[Symbol.asyncIterator]();

		// Two pulls in flight before the first chunk arrives: both must be answered in order.
		const [first, second] = await Promise.all([iterator.next(), iterator.next()]);

		expect(first.value).toEqual(new Uint8Array([1]));
		expect(second.value).toEqual(new Uint8Array([2]));
	});

	test("cancels the producer when the consumer stops early", async () => {
		let finalized = false;
		async function* source(): AsyncIterable<Uint8Array> {
			try {
				yield new Uint8Array([1]);
				yield new Uint8Array([2]);
			} finally {
				finalized = true;
			}
		}
		const { sender, receiver } = createChannelPair();
		const iterator = receiver.receiveStream(sender.sendStream(source()))[Symbol.asyncIterator]();
		await iterator.next();

		// The consumer breaks out of the stream while the producer still has a chunk to yield.
		await iterator.return?.();

		await waitFor(() => finalized, 50);
		expect(finalized).toBe(true);
	});

	test("tells the producer its stream is gone when the channel closes", async () => {
		let finalized = false;
		const stalled = Promise.withResolvers<never>();
		async function* source(): AsyncIterable<Uint8Array> {
			try {
				yield new Uint8Array([1]);
				await stalled.promise;
			} finally {
				finalized = true;
			}
		}
		const { sender, receiver } = createChannelPair();
		const iterator = receiver.receiveStream(sender.sendStream(source()))[Symbol.asyncIterator]();
		await iterator.next();

		// The producer is suspended on its yield: closing must run its finally.
		sender.close(new Error("worker terminated"));

		await waitFor(() => finalized, 50);
		expect(finalized).toBe(true);
	});
});
