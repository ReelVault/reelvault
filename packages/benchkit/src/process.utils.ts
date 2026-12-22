import { sleep, spawn } from "bun";

const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;
const DEFAULT_HEALTH_POLL_MS = 300;
/** How long a child gets to exit on SIGTERM before SIGKILL. */
const STOP_GRACE_MS = 5_000;

export interface ManagedProcess {
	pid: number;
	exited: Promise<number>;
	/** Resolves once stdout/stderr have been drained (to the log file, if one was given). */
	logs: Promise<void>;
	/** Kills the process (SIGTERM, then SIGKILL after a grace period) and resolves once it is gone. */
	stop(): Promise<void>;
}

export interface ManagedProcessOptions {
	cmd: string[];
	cwd: string;
	env: Record<string, string>;
	/** stdout+stderr are streamed into this file while the process runs. */
	logPath?: string | undefined;
}

/** Reads a stream to EOF, handing every chunk to `write`; never buffers the whole output. */
async function drainStream(stream: ReadableStream<Uint8Array>, write: (chunk: Uint8Array) => number | Promise<number>): Promise<void> {
	for await (const chunk of stream) await write(chunk);
}

/**
 * Spawns a long-running child process and drains its output continuously. Both
 * pipes are always consumed: a child that fills an unread pipe blocks forever.
 * With `logPath` the chunks are streamed to a file sink (bounded memory, and the
 * log exists while the process runs); without it they are discarded.
 */
export function spawnManagedProcess(options: ManagedProcessOptions): ManagedProcess {
	const child = spawn({ cmd: options.cmd, cwd: options.cwd, env: options.env, stdout: "pipe", stderr: "pipe" });
	const logs = (async (): Promise<void> => {
		if (!options.logPath) {
			// A sink without a write algorithm discards chunks: the pipes drain,
			// nothing is buffered.
			await Promise.all([child.stdout.pipeTo(new WritableStream<Uint8Array>()), child.stderr.pipeTo(new WritableStream<Uint8Array>())]);

			return;
		}

		const sink = Bun.file(options.logPath).writer();
		try {
			await Promise.all([drainStream(child.stdout, (chunk) => sink.write(chunk)), drainStream(child.stderr, (chunk) => sink.write(chunk))]);
		} finally {
			await sink.end();
		}
	})();

	return {
		pid: child.pid,
		exited: child.exited,
		logs,
		stop: async () => {
			if (child.exitCode !== null) {
				await child.exited;

				return;
			}

			child.kill("SIGTERM");
			const exitedAfterTerm = await Promise.race([child.exited.then(() => true), sleep(STOP_GRACE_MS).then(() => false)]);
			if (!exitedAfterTerm) child.kill("SIGKILL");
			await child.exited;
		},
	};
}

export interface HealthOptions {
	timeoutMs?: number;
	pollMs?: number;
}

/** Polls `url` until it responds 2xx, then resolves; throws on timeout. */
export async function waitForHealth(url: string, options: HealthOptions = {}): Promise<void> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
	const pollMs = options.pollMs ?? DEFAULT_HEALTH_POLL_MS;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			// Per-attempt deadline: an endpoint that accepts the connection but never
			// answers must abort at the latest when the overall budget runs out.
			const response = await fetch(url, { signal: AbortSignal.timeout(Math.max(deadline - Date.now(), 0)) });
			// The body is not needed; release the connection instead of pinning it until GC.
			await response.body?.cancel();
			if (response.ok) return;
		} catch {
			// not up yet
		}

		await sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 0)));
	}

	throw new Error(`Process did not become healthy within ${timeoutMs}ms (polled ${url})`);
}
