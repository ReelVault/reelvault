import { detach, detachCatching } from "@/utils/async/promise.utils";

import { rehydratePluginWorkerError, serializePluginWorkerError } from "./plugin-worker.errors";
import type { PluginWorkerStreamMessage } from "./plugin-worker.types";

/**
 * Byte streams over the worker bridge.
 *
 * A stream is identified by one id and is strictly pull-driven: the consumer
 * asks for the next chunk (`pull`), the producer reads exactly one chunk and
 * answers (`chunk`/`end`/`error`). Nothing is buffered ahead of the consumer,
 * so a slow plugin cannot grow an unbounded queue of chunks in either thread,
 * and a terminated worker can fail every open stream instead of leaving a
 * consumer waiting forever.
 */

interface OutboundStream {
	source: AsyncIterator<Uint8Array>;
	/** Pulls that arrived while a read was already running. */
	queuedPulls: number;
	reading: boolean;
}

interface InboundWaiter {
	resolve: (result: IteratorResult<Uint8Array>) => void;
	reject: (error: unknown) => void;
}

interface InboundStream {
	chunks: Uint8Array[];
	waiters: InboundWaiter[];
	done: boolean;
	failure: Error | undefined;
}

/**
 * One side of the stream wire. Both the adapter (over the Worker port) and
 * the worker entry (over its parent port) own one instance; `post` delivers a
 * stream message to the peer.
 */
export class PluginWorkerStreamChannel {
	private readonly post: (message: PluginWorkerStreamMessage) => void;
	private readonly outbound = new Map<number, OutboundStream>();
	private readonly inbound = new Map<number, InboundStream>();
	private nextId = 1;

	constructor(post: (message: PluginWorkerStreamMessage) => void) {
		this.post = post;
	}

	/** Hands the peer a reference id for `stream`; the first pull starts reading it. */
	sendStream(stream: AsyncIterable<Uint8Array>): number {
		const id = this.nextId;
		this.nextId += 1;
		this.outbound.set(id, { source: stream[Symbol.asyncIterator](), queuedPulls: 0, reading: false });

		return id;
	}

	/** Rebuilds the peer's stream as a local async iterable that pulls on demand. */
	receiveStream(id: number): AsyncIterable<Uint8Array> {
		this.inbound.set(id, { chunks: [], waiters: [], done: false, failure: undefined });

		return { [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => this.iteratorFor(id) };
	}

	handleMessage(message: PluginWorkerStreamMessage): void {
		switch (message.action) {
			case "pull":
				this.pump(message.id);

				return;
			case "chunk":
				this.deliver(message.id, message.chunk);

				return;
			case "end":
				this.finish(message.id);

				return;
			case "cancel":
				this.cancel(message.id);

				return;
			case "error":
				this.fail(message.id, rehydratePluginWorkerError(message.error));
		}
	}

	/** Fails every open stream with `error`; the peer is gone and nothing may wait forever. */
	close(error: Error): void {
		for (const stream of this.outbound.values()) closeSource(stream.source);
		this.outbound.clear();
		for (const id of this.inbound.keys()) this.fail(id, error);
		this.inbound.clear();
	}

	private iteratorFor(id: number): AsyncIterator<Uint8Array> {
		return {
			next: async (): Promise<IteratorResult<Uint8Array>> => await this.nextChunk(id),
			return: (): Promise<IteratorResult<Uint8Array>> => {
				// An early stop must reach the producer: without the cancel it
				// stays suspended at its yield and its `finally` never runs.
				if (this.inbound.delete(id)) this.post({ type: "stream", id, action: "cancel" });

				return Promise.resolve({ done: true, value: undefined });
			},
		};
	}

	private async nextChunk(id: number): Promise<IteratorResult<Uint8Array>> {
		const stream = this.inbound.get(id);
		if (!stream) return { done: true, value: undefined };

		const chunk = stream.chunks.shift();
		if (chunk !== undefined) return { done: false, value: chunk };
		if (stream.failure) throw stream.failure;
		if (stream.done) return { done: true, value: undefined };

		return await new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
			stream.waiters.push({ resolve, reject });
			this.post({ type: "stream", id, action: "pull" });
		});
	}

	private deliver(id: number, chunk: Uint8Array): void {
		const stream = this.inbound.get(id);
		if (!stream) return;

		const waiter = stream.waiters.shift();
		if (waiter) {
			waiter.resolve({ done: false, value: chunk });

			return;
		}
		stream.chunks.push(chunk);
	}

	private finish(id: number): void {
		const stream = this.inbound.get(id);
		if (!stream) return;

		// The iterator is done: drop the entry so a plugin that keeps pulling
		// open streams cannot grow the map.
		this.inbound.delete(id);
		stream.done = true;
		for (const waiter of stream.waiters.splice(0)) waiter.resolve({ done: true, value: undefined });
	}

	/** The consumer stopped early: close the producer so its `finally` runs. */
	private cancel(id: number): void {
		const stream = this.outbound.get(id);
		if (!stream) return;

		this.outbound.delete(id);
		closeSource(stream.source);
	}

	private fail(id: number, error: Error): void {
		const stream = this.inbound.get(id);
		if (!stream) return;

		// A generator that threw is closed too: later pulls answer done.
		this.inbound.delete(id);
		stream.failure = error;
		for (const waiter of stream.waiters.splice(0)) waiter.reject(error);
	}

	private pump(id: number): void {
		const stream = this.outbound.get(id);
		if (!stream) return;

		if (stream.reading) {
			stream.queuedPulls += 1;

			return;
		}
		stream.reading = true;
		detach(this.readNext(id, stream));
	}

	/** Reads exactly one chunk for one pull; the read owns its errors and always answers the peer. */
	private async readNext(id: number, stream: OutboundStream): Promise<void> {
		try {
			const next = await stream.source.next();
			if (next.done) {
				this.outbound.delete(id);
				this.post({ type: "stream", id, action: "end" });

				return;
			}
			this.post({ type: "stream", id, action: "chunk", chunk: next.value });
		} catch (error) {
			this.outbound.delete(id);
			this.post({ type: "stream", id, action: "error", error: serializePluginWorkerError(error) });
		} finally {
			stream.reading = false;
		}

		if (stream.queuedPulls > 0) {
			stream.queuedPulls -= 1;
			this.pump(id);
		}
	}
}

/**
 * Tells a producer its stream is gone so its `finally` runs. The peer is
 * already dead, so a cleanup failure has nowhere to go.
 */
function closeSource(source: AsyncIterator<Uint8Array>): void {
	const returned = source.return?.();
	if (returned) detachCatching(returned);
}
