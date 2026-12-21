import { resolve } from "node:path";

import { DomainError, fsErrorCode } from "@/utils/errors/domain.errors";
import { isSubpath } from "@/utils/filesystem/path.utils";

export function unsafeEntryPath(entryPath: string): DomainError {
	return new DomainError("validation", `Plugin package contains an unsafe entry path: ${entryPath}`, {
		code: "plugin.package_path_unsafe",
		params: { path: entryPath },
	});
}

export function unpackedTooLarge(): DomainError {
	return new DomainError("validation", "Plugin package exceeds the uncompressed size limit", {
		code: "plugin.package_unpacked_too_large",
	});
}

/** More entries than any real plugin holds; every directory, link and empty file counts, so a tiny archive cannot exhaust inodes. */
export const MAX_ARCHIVE_ENTRIES = 50_000;

/** Returns a counter that throws once an archive holds more than `limit` entries. */
export function createEntryCounter(limit: number = MAX_ARCHIVE_ENTRIES): () => void {
	let entries = 0;

	return () => {
		entries += 1;
		if (entries > limit) throw unpackedTooLarge();
	};
}

/** An entry whose path an earlier entry already holds as a directory, or the reverse. */
export function conflictingEntry(entryPath: string): DomainError {
	return new DomainError("validation", `Plugin package contains conflicting entries: ${entryPath}`, {
		code: "plugin.package_path_conflict",
		params: { path: entryPath },
	});
}

/**
 * Runs the filesystem write of one archive entry. A path an earlier entry holds as a directory (or the reverse)
 * is a malformed package, whichever archive format carries it.
 */
export function writeEntry(entryPath: string, write: () => void): void {
	try {
		write();
	} catch (error) {
		const code = fsErrorCode(error);
		if (code === "EISDIR" || code === "ENOTDIR") throw conflictingEntry(entryPath);

		throw error;
	}
}

/** A symlink entry the extractor refuses; `reason` completes the sentence "Plugin package contains <reason>: <name>". */
export function invalidSymlink(name: string, reason: string): DomainError {
	return new DomainError("validation", `Plugin package contains ${reason}: ${name}`, {
		code: "plugin.package_symlink_invalid",
		params: { path: name },
	});
}

/** Resolves an archive entry path under `workRoot`, refusing anything that could escape it. */
export function assertSafeDestination(workRoot: string, entryPath: string): string {
	const normalized = entryPath.replaceAll("\\", "/");
	// A NUL byte cannot name a file; refusing it here keeps the raw path error from surfacing as a server error.
	if (entryPath.includes("\0") || normalized.startsWith("/") || normalized.split("/").includes("..")) {
		throw unsafeEntryPath(entryPath);
	}

	const target = resolve(workRoot, normalized);
	if (target !== workRoot && !isSubpath(target, workRoot)) throw unsafeEntryPath(entryPath);

	return target;
}
