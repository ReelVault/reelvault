import { file as bunFile } from "bun";

import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError, isMissingFile } from "@/utils/errors/domain.errors";
import { readFile, statWithTimeout } from "@/utils/filesystem/file.utils";
import { isNonEmptyString } from "@/utils/types/type.utils";

import { adminLogsLog } from "./admin-logs.logger";
import { LOG_TAIL_BYTES, LOG_TAIL_LINE_CAP, type LogTailEntry } from "./admin-logs.types";
import { resolveLogFilePath } from "./files.service";

/**
 * Heap allowance per retained line beyond its characters: the string header
 * and its array slot. Lines weigh 2 bytes per code unit — the UTF-16 width —
 * so one weight covers 8-bit and 16-bit strings alike. A full 2 MiB ASCII
 * window (10,386 lines) retains ~2.4 MiB of heap (~246 B/line measured) and
 * weighs ~4.4 MiB, the safe side for a window dense in non-ASCII lines.
 */
const LOG_TAIL_LINE_OVERHEAD_BYTES = 48;
/** Heap allowance for the entry object, its lines array and the carry string. */
const LOG_TAIL_ENTRY_OVERHEAD_BYTES = 256;

/** Heap weight of one retained tail window (see {@link LOG_TAIL_LINE_OVERHEAD_BYTES}). */
export function weighLogTailEntry(entry: LogTailEntry): number {
	let bytes = LOG_TAIL_ENTRY_OVERHEAD_BYTES + entry.carry.length * 2;
	for (const line of entry.lines) bytes += line.length * 2 + LOG_TAIL_LINE_OVERHEAD_BYTES;

	return bytes;
}

/**
 * 8 MiB per GiB: 8 MiB at 1 GiB, 16 MiB at 2 GiB, 32 MiB at 4 GiB and above.
 * A full window weighs ~4.4 MiB, so the floor (also the unknown-RAM budget)
 * holds one full window; the ceiling holds the `maxSize` of four.
 */
export function logTailCacheBudget(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(8 * MIB, 8 * MIB, 32 * MIB);
}

/**
 * Log viewers poll every few seconds while the logger itself keeps appending
 * to the same file, so a stat-keyed cache invalidates on every request.
 * The tail is therefore tracked incrementally: only bytes appended since the
 * last read are split into lines, and the entry rebuilds from the 2 MiB
 * window when it expires, rotates (file shrank) or grows past the line cap.
 * The TTL only bounds memory staleness — new bytes are always read
 * incrementally — so it is sized to cover a viewer that polls slower than
 * its refresh interval without forcing a full 2 MiB re-read (30 s). Lines
 * are parsed and lowercased per query in `getLogs`, not retained here.
 */
const logTailCache = new MemoryCache<LogTailEntry>({
	ttlMs: 30_000,
	maxSize: 4,
	maxWeight: logTailCacheBudget(systemResourcesService),
	weigh: weighLogTailEntry,
	name: "admin.logTail",
});

/** Tail reads in flight, per resolved file: parallel polls share one read so appended bytes are split into lines once. */
const logTailReadsInFlight = new Map<string, Promise<LogTailEntry>>();

/**
 * Serves the log tail from the cache when only bytes were appended since the last read: only the new bytes are
 * split into lines. A rotated, truncated or over-cap entry is rebuilt from the tail window.
 */
function logFileIdentity(stats: { dev: number; ino: number; birthtimeMs: number }): string {
	return `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
}

export async function readLogTailLines(fileId?: string): Promise<LogTailEntry> {
	const { filePath } = resolveLogFilePath(fileId);
	const inFlight = logTailReadsInFlight.get(filePath);
	if (inFlight) return inFlight;

	const reading = readLogTailLinesUncoalesced(fileId, filePath);
	logTailReadsInFlight.set(filePath, reading);
	try {
		return await reading;
	} finally {
		if (logTailReadsInFlight.get(filePath) === reading) logTailReadsInFlight.delete(filePath);
	}
}

async function readLogTailLinesUncoalesced(fileId: string | undefined, filePath: string): Promise<LogTailEntry> {
	try {
		const stats = await statWithTimeout(filePath);
		const identity = logFileIdentity(stats);
		const cached = logTailCache.get(filePath);

		if (cached?.fileId === identity && stats.size >= cached.readOffset && cached.lines.length < LOG_TAIL_LINE_CAP) {
			if (stats.size > cached.readOffset) {
				const appended = await bunFile(filePath).slice(cached.readOffset, stats.size).text();
				appendTailLines(cached, appended);
				cached.readOffset = stats.size;
				cached.modifiedAtMs = stats.mtimeMs;
				logTailCache.set(filePath, cached);
			}

			return cached;
		}

		// The size/cap check above established the cached entry is unusable
		// (rotated, truncated or past the line cap). Drop it so getOrSet
		// rebuilds instead of returning the stale entry for the rest of its TTL.
		logTailCache.delete(filePath);

		return await logTailCache.getOrSet(filePath, () => readLogTailWindow(fileId));
	} catch (error) {
		// A log file that does not exist yet (fresh install, after a purge) is an empty log,
		// not a failure: the dashboard reads logs alongside everything else.
		if (isMissingFile(error)) return { lines: [], readOffset: 0, fileId: "", carry: "", modifiedAtMs: 0 };
		if (error instanceof DomainError && error.category === "not_found") throw error;

		adminLogsLog.logger.error("Failed to read log file tail", error, { fileId, filePath });
		throw new DomainError("internal", `Log file could not be read: ${fileId ?? filePath}`, { cause: error, code: "logs.read_failed" });
	}
}

/**
 * Reads only the tail of a log file (last ~2 MB) to avoid loading potentially
 * gigabyte-sized log files fully into memory. Small files are read whole.
 */
async function readLogTail(fileId?: string): Promise<{ content: string; truncated: boolean }> {
	const { filePath } = resolveLogFilePath(fileId);
	try {
		const fileSize = (await statWithTimeout(filePath)).size;
		if (fileSize <= LOG_TAIL_BYTES) {
			const content = await readFile(filePath, "utf-8");

			return { content, truncated: false };
		}

		const content = await bunFile(filePath)
			.slice(fileSize - LOG_TAIL_BYTES, fileSize)
			.text();

		return { content, truncated: true };
	} catch (error) {
		throw new DomainError("not_found", `Log file not found: ${fileId ?? filePath}`, { cause: error, code: "logs.file_not_found" });
	}
}

async function readLogTailWindow(fileId?: string): Promise<LogTailEntry> {
	const { filePath } = resolveLogFilePath(fileId);
	const { content, truncated } = await readLogTail(fileId);
	const lines = content.split("\n");
	// When reading a byte-slice tail, the first line may be cut mid-write — skip it.
	if (truncated && lines.length > 0) lines.shift();

	const stats = await statWithTimeout(filePath);
	const entry: LogTailEntry = {
		lines: [],
		// The window ends at the CURRENT size — otherwise the next read would
		// treat the whole pre-window file as "appended" and re-read it.
		readOffset: stats.size,
		fileId: logFileIdentity(stats),
		carry: "",
		modifiedAtMs: stats.mtimeMs,
	};
	appendTailLines(entry, lines.join("\n"));
	entry.carry = "";

	return entry;
}

/** Splits appended text into complete lines, carrying a trailing partial line over. */
function appendTailLines(entry: LogTailEntry, appended: string): void {
	const incoming = (entry.carry + appended).split("\n");
	entry.carry = incoming.pop() ?? "";
	for (const line of incoming) {
		if (!isNonEmptyString(line)) continue;
		entry.lines.push(line);
	}
}
