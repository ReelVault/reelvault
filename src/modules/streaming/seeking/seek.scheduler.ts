import type { PlaybackDecision } from "@reelvault/sdk/common";

import type { SeekResult } from "@/modules/streaming/streaming.types";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { detach } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";

interface SeekWaiter {
	resolve: (result: SeekResult) => void;
	reject: (error: unknown) => void;
}

interface PendingSeek {
	timer: Timer | null;
	offset: number;
	decision: PlaybackDecision;
	waiters: SeekWaiter[];
}

export type SeekExecutor = (sessionId: string, offset: number, decision: PlaybackDecision) => Promise<number | undefined>;

/**
 * Debounces rapid-fire seeks (timeline scrubbing) and serializes actual seek
 * execution per session via a mutex chain, so two seeks on the same session
 * can never race against each other.
 */
export class SeekScheduler {
	private readonly pending = new Map<string, PendingSeek>();
	private readonly locks = new KeyedMutex();
	private readonly seekingIds = new Set<string>();

	private readonly debounceMs: number;
	private readonly execute: SeekExecutor;

	constructor(debounceMs: number, execute: SeekExecutor) {
		this.debounceMs = debounceMs;
		this.execute = execute;
	}

	isSeeking(sessionId: string): boolean {
		return this.seekingIds.has(sessionId);
	}

	/**
	 * Resolves immediately with a buffered result, cancelling any pending debounce.
	 */
	resolveWithBufferedResult(sessionId: string, result: SeekResult): void {
		const pending = this.pending.get(sessionId);
		if (!pending) return;

		if (pending.timer) clearTimeout(pending.timer);

		this.pending.delete(sessionId);
		for (const waiter of pending.waiters) waiter.resolve(result);
	}

	schedule(sessionId: string, offset: number, decision: PlaybackDecision): Promise<SeekResult> {
		return new Promise<SeekResult>((resolve, reject) => {
			const existing = this.pending.get(sessionId);
			const pending: PendingSeek = existing ?? { timer: null, offset, decision, waiters: [] };

			if (pending.timer) clearTimeout(pending.timer);

			pending.offset = offset;
			pending.decision = decision;
			pending.waiters.push({ resolve, reject });
			pending.timer = setTimeout(() => {
				detach(this.flushSilently(sessionId, pending));
			}, this.debounceMs);
			pending.timer.unref();

			this.pending.set(sessionId, pending);
		});
	}

	/**
	 * Rejects every pending/queued seek. Used on shutdown.
	 */
	cancelAll(reason: string): void {
		for (const pending of this.pending.values()) {
			if (pending.timer) clearTimeout(pending.timer);

			for (const waiter of pending.waiters) waiter.reject(new DomainError("internal", reason, { code: "stream.seek_cancelled" }));
		}

		this.pending.clear();
	}

	/**
	 * Ends one session's seeking: rejects its pending debounce waiters and
	 * drops its lock so a later session can reuse the id. A flush already in
	 * flight is untouched — the executor's session guards reject it instead.
	 */
	cancelSession(sessionId: string): void {
		const pending = this.pending.get(sessionId);
		if (pending) {
			if (pending.timer) clearTimeout(pending.timer);

			this.pending.delete(sessionId);
			for (const waiter of pending.waiters)
				waiter.reject(new DomainError("internal", "Seek cancelled because the session ended", { code: "stream.seek_cancelled" }));
		}

		this.locks.forget(sessionId);
	}

	/**
	 * Runs `task` under the same per-session mutex that serializes seeks. Used by
	 * the software-encoder fallback restart so a seek and a fallback restart can
	 * never both tear down + restart the same session concurrently.
	 */
	async runExclusive<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
		return await this.locks.runExclusive(sessionId, task);
	}

	/** Flush wrapper that can never reject: flush delivers failures to its waiters. */
	private async flushSilently(sessionId: string, pending: PendingSeek): Promise<void> {
		try {
			await this.flush(sessionId, pending);
		} catch {
			// Errors are delivered to waiters inside flush(); nothing more to do here.
		}
	}

	private async flush(sessionId: string, pending: PendingSeek): Promise<void> {
		if (this.pending.get(sessionId) !== pending) return;

		this.pending.delete(sessionId);

		try {
			// Executor returns the actual content start (may differ from the requested
			// offset when stream copy begins at the preceding keyframe).
			const actualStart = await this.runExclusive(sessionId, () => this.runExecutor(sessionId, pending.offset, pending.decision));
			for (const waiter of pending.waiters) waiter.resolve({ startTime: actualStart ?? pending.offset, reusedBuffer: false });
		} catch (error) {
			for (const waiter of pending.waiters) waiter.reject(error);
		}
	}

	private async runExecutor(sessionId: string, offset: number, decision: PlaybackDecision): Promise<number | undefined> {
		this.seekingIds.add(sessionId);
		try {
			return await this.execute(sessionId, offset, decision);
		} finally {
			this.seekingIds.delete(sessionId);
		}
	}
}
