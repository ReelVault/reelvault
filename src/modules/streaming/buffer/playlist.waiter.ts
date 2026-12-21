import type { Subprocess } from "bun";

import { systemResourcesService } from "@/config/system-resources.service";
import { ffmpegProcessTracker } from "@/integrations/ffmpeg/process/ffmpeg.process-tracker";
import { playlistFileCache } from "@/modules/streaming/playlist/playlist.cache";
import type { SessionReservationTracker } from "@/modules/streaming/runtime/session-state/session-reservation.tracker";
import type { SessionStore } from "@/modules/streaming/runtime/session-state/session.store";
import type { StreamingSession } from "@/modules/streaming/streaming.types";
import { PLAYLIST_FILE_NAME } from "@/modules/streaming/utils/segment-name.utils";
import { CancellationError, delay, linkSignals } from "@/utils/async/cancellation.utils";
import { raceWithAbort, waitForFile } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { boundedFileExists, fileExists } from "@/utils/filesystem/file.utils";
import { isNullish } from "@/utils/types/type.utils";

/** A promise for the branch of a race that must stay silent. */
function neverSettles(): Promise<never> {
	return new Promise<never>(() => {
		// intentionally empty — the race is decided by another branch
	});
}

/** How often a wait looks for a process that is still being spawned. */
const PROCESS_LOOKUP_MS = 25;

/**
 * How often the cushion wait re-reads the playlist. A poll is a cache-hit
 * playlist read measured at ~15 µs CPU tight-loop (~87 µs marginal inside
 * this loop including the timer/stat machinery, interleaved `cpuUsage`):
 * polling every 50 ms instead of 250 ms costs ~+0.48 ms of read CPU
 * (~+2.8 ms all-in) per 2 s cushion worst case (40 vs 8 polls) while
 * cutting the average detection quantization for the second segment from
 * ~125 ms to ~25 ms on the first playlist after every start/seek.
 */
const CUSHION_POLL_MS = 50;

/** Placeholder unregister used until `registerWaiter` replaces it synchronously (no await in between). */
const noopUnregister = () => {
	// intentionally empty
};

interface PlaylistWaitHandle {
	reject(error: DomainError): void;
	abort(): void;
}

/** One error for every path that ends a playlist wait: the client sees a typed 404, not a timeout. */
function sessionEndedError(): DomainError {
	return new DomainError("not_found", "Streaming session ended while waiting for its playlist", { code: "stream.session_not_found" });
}

/** The exit code alone says nothing about an OOM kill — carry ffmpeg's last lines into the log. */
function processExitedError(process: Subprocess, exitCode: number | null): DomainError {
	const stderrTail = ffmpegProcessTracker.getStderrTail(process);
	const reason = stderrTail ? `; stderr: ${stderrTail}` : "";

	return new DomainError(
		"internal",
		`Streaming process exited before creating the playlist (exit code ${String(exitCode)}, signal ${String(process.signalCode ?? "none")}${reason})`,
		{ code: "streaming_process_exited" },
	);
}

export class PlaylistWaiter {
	private readonly cushionedSessions = new Set<string>();
	/** In-flight playlist waits per session, so a release fails them instead of polling a deleted directory. */
	private readonly waiters = new Map<string, Set<PlaylistWaitHandle>>();
	private readonly store: SessionStore;
	private readonly reservations: SessionReservationTracker;
	private readonly getFilePath: (sessionId: string, fileName: string) => string;
	private readonly hlsSegmentDuration: number;

	constructor(
		store: SessionStore,
		reservations: SessionReservationTracker,
		getFilePath: (sessionId: string, fileName: string) => string,
		hlsSegmentDuration: number,
	) {
		this.store = store;
		this.reservations = reservations;
		this.getFilePath = getFilePath;
		this.hlsSegmentDuration = hlsSegmentDuration;
	}

	async waitForPlaylist(
		sessionId: string,
		timeoutMs: number,
		retryWithSoftwareEncoder: (sessionId: string, session: StreamingSession) => Promise<boolean>,
		signal?: AbortSignal,
	): Promise<void> {
		const playlistPath = this.getFilePath(sessionId, PLAYLIST_FILE_NAME);

		if (!(await boundedFileExists(playlistPath))) {
			let session = this.store.get(sessionId);
			const exitCode = session?.process?.exitCode ?? null;
			if (session && !isNullish(exitCode) && session.process) {
				const restarted = await retryWithSoftwareEncoder(sessionId, session);
				if (!restarted) throw processExitedError(session.process, exitCode);

				session = this.store.get(sessionId);
			}

			if (!(session || this.reservations.isPending(sessionId))) {
				throw new DomainError("internal", "Streaming process was not started", { code: "streaming_process_not_started" });
			}

			// The waiter owns a controller so `invalidate` stops the fs.watch/poll
			// loop itself, not just the promise race that observes it.
			const waitController = new AbortController();
			const waitSignal = linkSignals(waitController.signal, signal);
			let unregister = noopUnregister;
			const cancelled = new Promise<never>((_resolve, reject) => {
				unregister = this.registerWaiter(sessionId, { reject, abort: () => waitController.abort(sessionEndedError()) });
			});

			try {
				// fs.watch drives the wake-up; the tick below is only the fallback when
				// no watcher can be created — keep it tight, it sits on playback start.
				await Promise.race([
					waitForFile(playlistPath, timeoutMs, 25, waitSignal),
					this.exitOrFallback(sessionId, playlistPath, session?.process, retryWithSoftwareEncoder, waitSignal),
					cancelled,
				]);
			} catch (error) {
				if (error instanceof DomainError && error.category === "timeout") {
					throw new DomainError("timeout", `Playlist was not generated within ${timeoutMs}ms`, {
						cause: error,
						code: "playlist_generation_timeout",
					});
				}

				throw error;
			} finally {
				unregister();
				waitController.abort();
			}
		}

		await this.waitForInitialPlaylistCushion(sessionId, playlistPath, signal);
	}

	/**
	 * Never resolves while ffmpeg runs. When it dies before writing the playlist it tries the one-shot software
	 * fallback; a restarted process is watched in turn, and only a dead process with no fallback left rejects. A
	 * process that exited after writing the playlist is not a failure.
	 * A playlist request usually arrives while the process is still being spawned (a pending reservation), so
	 * the process is looked up again until one appears.
	 */
	private async exitOrFallback(
		sessionId: string,
		playlistPath: string,
		spawned: Subprocess | null | undefined,
		retryWithSoftwareEncoder: (sessionId: string, session: StreamingSession) => Promise<boolean>,
		signal: AbortSignal,
	): Promise<never> {
		let watched: Subprocess | null | undefined = spawned;
		for (;;) {
			watched = await this.waitForSpawnedProcess(sessionId, watched, signal);
			const exitCode = await raceWithAbort(watched.exited, signal);
			// A short clip is remuxed and ffmpeg exits cleanly before the file watcher noticed the playlist.
			// Park until the wait aborts, so this losing branch settles then instead
			// of lingering on a promise that never settles.
			if (await fileExists(playlistPath)) return await raceWithAbort(neverSettles(), signal);
			if (signal.aborted) throw signal.reason ?? new CancellationError("Operation aborted");

			const session = this.store.get(sessionId);
			if (!(session && (await retryWithSoftwareEncoder(sessionId, session)))) throw processExitedError(watched, exitCode);

			const restarted = this.store.get(sessionId)?.process;
			// A fallback that was already spent reports success without a new process: waiting on the dead one again would loop.
			if (restarted === watched) throw processExitedError(watched, exitCode);

			watched = restarted;
		}
	}

	/** Polls the store until the ffmpeg process being spawned registers, or the wait aborts. */
	private async waitForSpawnedProcess(sessionId: string, spawned: Subprocess | null | undefined, signal: AbortSignal): Promise<Subprocess> {
		let watched = spawned;
		while (!watched) {
			try {
				await delay(PROCESS_LOOKUP_MS, signal);
			} catch (error) {
				if (!signal.aborted) throw error;
				// Keep the abort's reason (a session-ended 404 or a client
				// disconnect) instead of delay's cancellation error.
				throw signal.reason ?? new CancellationError("Operation aborted");
			}
			watched = this.store.get(sessionId)?.process;
		}

		return watched;
	}

	private async waitForInitialPlaylistCushion(sessionId: string, playlistPath: string, signal?: AbortSignal): Promise<void> {
		const session = this.store.get(sessionId);
		if (!session) return;

		if (this.cushionedSessions.has(sessionId)) return;

		const targetSegments = 2;
		const targetBufferedSeconds = targetSegments * this.hlsSegmentDuration;
		const cushionDeadline = Date.now() + systemResourcesService.scaledTimeoutMs(2_000);
		while (Date.now() < cushionDeadline) {
			if (signal?.aborted) return;

			if (!isNullish(session.process?.exitCode)) break;

			try {
				// The shared cache dedupes the stat+read+parse per (mtime, size), so an
				// unchanged playlist between ticks costs one stat instead of a full
				// read and parse — and the following playlist request reuses the views.
				const result = await playlistFileCache.read(
					sessionId,
					playlistPath,
					this.hlsSegmentDuration,
					this.store.get(sessionId)?.generation,
				);
				if (
					result.ok &&
					(result.analysis.complete ||
						result.analysis.bufferedSeconds >= targetBufferedSeconds ||
						result.analysis.segments.length >= targetSegments)
				) {
					break;
				}
			} catch {
				// Playlist may be in the middle of being updated on disk
			}

			await delay(CUSHION_POLL_MS, signal);
		}

		if (this.store.get(sessionId)) this.cushionedSessions.add(sessionId);
	}

	/** Fails and aborts every playlist wait of this session, so a release answers immediately instead of polling. */
	invalidate(sessionId: string): void {
		this.cushionedSessions.delete(sessionId);
		const waiters = this.waiters.get(sessionId);
		if (!waiters) return;

		this.waiters.delete(sessionId);
		for (const waiter of waiters) {
			waiter.abort();
			waiter.reject(sessionEndedError());
		}
	}

	private registerWaiter(sessionId: string, waiter: PlaylistWaitHandle): () => void {
		const waiters = this.waiters.get(sessionId) ?? new Set<PlaylistWaitHandle>();
		waiters.add(waiter);
		this.waiters.set(sessionId, waiters);

		return () => {
			waiters.delete(waiter);
			if (waiters.size === 0) this.waiters.delete(sessionId);
		};
	}

	clear(): void {
		this.cushionedSessions.clear();
		for (const sessionId of this.waiters.keys()) this.invalidate(sessionId);
	}
}
