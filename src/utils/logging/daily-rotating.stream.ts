import fs from "node:fs";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";

import { MIB } from "@/utils/bytes/bytes.utils";
import { formatDateOnly } from "@/utils/time/time.utils";

import { archiveExistingFile, archiveTarget, currentLogDate } from "./file-archive.utils";

type LogDateProvider = () => string;

/** Cap for one active log file; size rotation archives the full file before it grows past this. */
export const MAX_LOG_FILE_BYTES = 50 * MIB;
const LOG_DIRECTORY_MODE = 0o700;
const LOG_FILE_MODE = 0o600;

export class DailyRotatingStream extends Writable {
	private stream: fs.WriteStream;
	private currentDate: string;
	private nextRolloverAt: number;
	private currentBytes = 0;
	private failed = false;
	private pendingWriteDone: (() => void) | undefined;
	private rotationWaiters: Array<(error?: Error | null) => void> = [];
	/** Resolves once every line handed to the file stream has reached the file, not just its buffer. */
	flush(): Promise<void> {
		if (this.failed || this.stream.destroyed) return Promise.resolve();

		return new Promise((resolve) => {
			this.stream.write(Buffer.alloc(0), () => resolve());
		});
	}

	private rotationInFlight = false;
	private readonly activePath: string;
	private readonly dateProvider: LogDateProvider;
	private readonly usesWallClock: boolean;
	private readonly maxBytes: number;

	constructor(activePath: string, dateProvider: LogDateProvider = currentLogDate, maxBytes: number = MAX_LOG_FILE_BYTES) {
		super();
		this.activePath = activePath;
		this.dateProvider = dateProvider;
		this.usesWallClock = dateProvider === currentLogDate;
		this.maxBytes = maxBytes;
		this.currentDate = dateProvider();
		this.nextRolloverAt = this.usesWallClock ? nextDayBoundaryMs(this.currentDate) : 0;

		prepareLogDirectory(dirname(activePath));
		this.archiveStaleFile();
		const existing = fs.statSync(activePath, { throwIfNoEntry: false });
		this.currentBytes = existing?.isFile() ? existing.size : 0;
		secureExistingFile(activePath);
		this.stream = this.openStream();
		this.on("error", (error) => {
			// A stream consumer that still destroys this sink with an error must not
			// turn a disk failure into an uncaughtException that takes the server down.
			console.error("[logger] log stream error; disabling sink:", error);
			this.failed = true;
		});
	}

	override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
		this.writeWithRotation(chunk, encoding, callback);
	}

	/**
	 * Pino writes one line per call. Lines queue here while the file stream is
	 * behind (its `drain` wait), and Node hands the whole backlog to `_writev`.
	 * Writing it as one buffer keeps the backlog from growing without bound —
	 * one write per line costs a threadpool round trip each and cannot keep up
	 * at request-log volume. Rotation is checked once per batch.
	 */
	override _writev(chunks: Array<{ chunk: Buffer | string; encoding: BufferEncoding }>, callback: (error?: Error | null) => void): void {
		const buffers = chunks.map(({ chunk, encoding }) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)));
		this.writeWithRotation(Buffer.concat(buffers), "utf8", callback);
	}

	private writeToStream(
		chunk: Buffer | string,
		encoding: BufferEncoding,
		byteLength: number,
		callback: (error?: Error | null) => void,
	): void {
		if (this.failed || this.stream.destroyed) {
			callback();

			return;
		}

		this.currentBytes += byteLength;
		if (this.stream.write(chunk, encoding)) {
			callback();

			return;
		}

		const done = (): void => {
			this.stream.off("drain", done);
			if (this.pendingWriteDone === done) this.pendingWriteDone = undefined;
			callback();
		};
		this.pendingWriteDone = done;
		this.stream.once("drain", done);
	}

	private writeWithRotation(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
		if (this.failed) {
			callback();

			return;
		}

		const byteLength = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding);
		const dateDue = Date.now() >= this.nextRolloverAt;
		const sizeDue = this.currentBytes > 0 && this.currentBytes + byteLength > this.maxBytes;
		if (!(dateDue || sizeDue)) {
			this.writeToStream(chunk, encoding, byteLength, callback);

			return;
		}

		this.rotateIfNeeded(byteLength, (rotateError) => {
			if (this.failed || rotateError) {
				callback();

				return;
			}

			this.writeToStream(chunk, encoding, byteLength, callback);
		});
	}

	override _final(callback: (error?: Error | null) => void): void {
		if (this.failed || this.stream.destroyed) {
			callback();

			return;
		}

		this.stream.end(() => callback());
	}

	override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
		if (!this.stream.destroyed) this.stream.destroy();
		callback(error);
	}

	private openStream(): fs.WriteStream {
		const stream = fs.createWriteStream(this.activePath, { flags: "a", mode: LOG_FILE_MODE });
		stream.on("error", (error) => this.fail(error));

		return stream;
	}

	private fail(error: unknown): void {
		if (this.failed) return;

		this.failed = true;
		console.error("[logger] log write failed; disabling sink:", error);
		const done = this.pendingWriteDone;
		this.pendingWriteDone = undefined;
		done?.();
		const waiters = this.rotationWaiters;
		this.rotationWaiters = [];
		this.rotationInFlight = false;
		for (const waiter of waiters) waiter();
		if (!this.stream.destroyed) this.stream.destroy();
	}

	private archiveStaleFile(): void {
		try {
			const existing = fs.statSync(this.activePath, { throwIfNoEntry: false });
			if (!existing) return;

			const fileDate = currentLogDateFromTimestamp(existing.mtimeMs);
			if (fileDate === this.currentDate) return;

			const directory = join(dirname(this.activePath), fileDate);
			let target = archiveTarget(directory, this.activePath, 0);
			let attempt = 1;
			while (fs.existsSync(target)) {
				target = archiveTarget(directory, this.activePath, attempt);
				attempt += 1;
			}

			fs.mkdirSync(directory, { recursive: true, mode: LOG_DIRECTORY_MODE });
			fs.renameSync(this.activePath, target);
		} catch {
			// best-effort — an archive failure must never crash the logger
		}
	}

	private rotateIfNeeded(chunkBytes: number, callback: (error?: Error | null) => void): void {
		const nextDate = this.dateProvider();
		const sizeDue = this.currentBytes > 0 && this.currentBytes + chunkBytes > this.maxBytes;
		if (nextDate === this.currentDate && !sizeDue) {
			if (this.usesWallClock) this.nextRolloverAt = nextDayBoundaryMs(this.currentDate);

			callback();

			return;
		}

		this.rotationWaiters.push(callback);
		if (this.rotationInFlight) return;

		this.rotationInFlight = true;
		// A size rotation archives today's file into today's folder; a date rotation moves to the new date.
		this.performRotation(nextDate, () => {
			const waiters = this.rotationWaiters;
			this.rotationWaiters = [];
			this.rotationInFlight = false;
			for (const waiter of waiters) waiter();
		});
	}

	private performRotation(nextDate: string, finish: () => void): void {
		this.stream.end(() => {
			if (this.failed) {
				finish();

				return;
			}

			archiveExistingFile(this.activePath, this.currentDate, (archiveError) => {
				if (archiveError) {
					this.fail(archiveError);
					finish();

					return;
				}

				this.currentDate = nextDate;
				this.currentBytes = 0;
				this.nextRolloverAt = this.usesWallClock ? nextDayBoundaryMs(nextDate) : 0;
				this.stream = this.openStream();
				finish();
			});
		});
	}
}

function prepareLogDirectory(directory: string): void {
	fs.mkdirSync(directory, { recursive: true, mode: LOG_DIRECTORY_MODE });
	try {
		fs.chmodSync(directory, LOG_DIRECTORY_MODE);
	} catch {
		// Best effort: filesystems without POSIX modes (Windows) keep the default.
	}
}

function secureExistingFile(path: string): void {
	try {
		if (fs.existsSync(path)) fs.chmodSync(path, LOG_FILE_MODE);
	} catch {
		// Best effort: filesystems without POSIX modes (Windows) keep the default.
	}
}

function nextDayBoundaryMs(dateString: string): number {
	const year = Number(dateString.slice(0, 4));
	const month = Number(dateString.slice(5, 7));
	const day = Number(dateString.slice(8, 10));

	return new Date(year, month - 1, day + 1).getTime();
}

function currentLogDateFromTimestamp(timestamp: number): string {
	return formatDateOnly(new Date(timestamp));
}
