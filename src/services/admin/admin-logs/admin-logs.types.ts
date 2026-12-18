import { MIB } from "@/utils/bytes/bytes.utils";

export const LOG_TAIL_BYTES = 2 * MIB;
export const LOG_MAX_PARSED_LINES = 10_000;
/** Appends beyond this many cached lines force a rebuild from the tail window. */
export const LOG_TAIL_LINE_CAP = 40_000;

/**
 * The retained tail window: raw lines only. Parsed objects and lowercased
 * copies are rebuilt per query from these lines (see `getLogs`), so one
 * 2 MiB window retains ~2.4 MiB of heap instead of ~6.6 MiB.
 */
export interface LogTailEntry {
	lines: string[];
	/** File size the cache has consumed so far — appends past it are read incrementally. */
	readOffset: number;
	/** Filesystem identity (dev, inode, birth time) so a rename rotation invalidates the cache even when the new file is larger. */
	fileId: string;
	carry: string;
	/** Last modification time of the tailed file: plain-text lines carry no timestamp of their own. */
	modifiedAtMs: number;
}
