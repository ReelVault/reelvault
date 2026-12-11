// blocks: ok-file — marker and version files are a few bytes; whole trees move by single-syscall renames, and recursive deletes go to .update-discard/ for asynchronous removal
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { detachCatching } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import {
	componentMarkerName,
	DISCARD_DIR,
	LAUNCHER_FILE_NAMES,
	PREVIOUS_DIR,
	SERVER_DIR_NAMES,
	type UpdateComponent,
	WEB_DIR_NAMES,
} from "./update-environment.utils";

/**
 * File and directory names an update of the given component moves aside and
 * replaces. The server set also owns `bin/` (bundled ffmpeg) — a server
 * archive never carries one, so an existing `bin/` stays live across updates.
 */
function componentNames(component: UpdateComponent): readonly string[] {
	return component === "server" ? [...SERVER_DIR_NAMES, ...LAUNCHER_FILE_NAMES] : WEB_DIR_NAMES;
}

const logger = createLogger("UpdateSwap");

/** Discard-name sequence within a process; the pid in the name separates processes on the same install root. */
let discardSequence = 0;

/**
 * Renames a doomed tree into `.update-discard/` under a unique name and deletes it asynchronously. The rename is
 * a single syscall, so a swap that runs while the server is serving never waits for a recursive delete — the
 * systemd watchdog heartbeat keeps beating on the same event loop. The unique name cannot collide with the
 * fixed-name discards a rollback creates. If the process stops before the detached delete finishes, the tree
 * stays under `.update-discard/` and the next boot removes it with the other stale update scratch.
 */
function discardTree(root: string, source: string, label: string): void {
	const discard = join(root, DISCARD_DIR);
	mkdirSync(discard, { recursive: true });
	discardSequence++;
	const target = join(discard, `${label}-${process.pid}-${discardSequence}`);
	renameSync(source, target);
	detachCatching(removeTree(target), (error) => logger.warn("Could not remove discarded update tree", { target, error }));
}

function discardTreeIfPresent(root: string, source: string, label: string): void {
	if (existsSync(source)) discardTree(root, source, label);
}

/**
 * Moves the live files of `component` into `.previous/` and moves the
 * extracted release into their place. Atomic renames on the same volume —
 * safe while the server is running. `data/` and `settings.env` are never
 * touched.
 */
export function swapIntoPlace(
	root: string,
	stagedDir: string,
	component: UpdateComponent,
	replacedVersion: string,
	rename: (oldPath: string, newPath: string) => void = renameSync,
): void {
	const previous = join(root, PREVIOUS_DIR);
	mkdirSync(previous, { recursive: true });

	const movedAside: string[] = [];
	try {
		for (const name of componentNames(component)) {
			const source = join(root, name);
			if (!existsSync(source)) continue;
			if (name === "bin" && !existsSync(join(stagedDir, name))) continue;

			// A new update supersedes the previous rollback point: move the destination
			// to the discard area first, otherwise POSIX rename fails with ENOTEMPTY once
			// `.previous/<name>` exists from an earlier update. The rename is a single
			// syscall; the discarded tree is deleted asynchronously.
			discardTreeIfPresent(root, join(previous, name), name);
			rename(source, join(previous, name));
			movedAside.push(name);
		}
	} catch (error) {
		// A live file that could not be moved aside leaves the others already moved: put them back.
		for (const name of movedAside) renameSync(join(previous, name), join(root, name));

		throw error;
	}
	writeFileSync(join(previous, componentMarkerName(component)), replacedVersion);

	const moved: string[] = [];
	try {
		for (const name of componentNames(component)) {
			const source = join(stagedDir, name);
			if (!existsSync(source)) continue;
			rename(source, join(root, name));
			moved.push(name);
		}
	} catch (error) {
		// A failure mid-swap must not leave the install root without its server. The partly
		// moved-in release trees are renamed to the discard area (single syscalls) so the
		// previous set can be put back at once; their deletion runs asynchronously.
		for (const name of moved) discardTree(root, join(root, name), name);

		for (const name of componentNames(component)) {
			const backup = join(previous, name);
			if (existsSync(backup)) renameSync(backup, join(root, name));
		}

		throw error;
	}
}

/**
 * Swaps the extracted web dist in directly: the zip root IS the new `web/`.
 * The old directory moves to `.previous/web` for a component rollback.
 */
export function swapWebDirectory(root: string, extractedDir: string, replacedVersion: string): void {
	const previous = join(root, PREVIOUS_DIR);
	mkdirSync(previous, { recursive: true });

	const current = join(root, "web");
	if (existsSync(current)) {
		// Same as the server swap: the latest update owns the rollback slot, and the
		// superseded snapshot is discarded by rename, deleted asynchronously.
		discardTreeIfPresent(root, join(previous, "web"), "web");
		renameSync(current, join(previous, "web"));
	}
	writeFileSync(join(previous, componentMarkerName("web")), replacedVersion);

	try {
		renameSync(extractedDir, current);
	} catch (error) {
		const backup = join(previous, "web");
		if (existsSync(backup)) renameSync(backup, current);
		throw error;
	}
}

/** Restores the `.previous/` set of `component`; the displaced version goes to `.update-discard/`. */
export function swapBackFromPrevious(root: string, component: UpdateComponent): string {
	const previous = join(root, PREVIOUS_DIR);
	const restoredVersion = readPreviousVersion(root, component);
	const discard = join(root, DISCARD_DIR);
	mkdirSync(discard, { recursive: true });

	for (const name of componentNames(component)) {
		const current = join(root, name);
		if (existsSync(current)) renameSync(current, join(discard, name));

		const backup = join(previous, name);
		if (existsSync(backup)) renameSync(backup, join(root, name));
	}
	// One marker file: a single unlink, not a tree delete.
	const markerPath = join(previous, componentMarkerName(component));
	if (existsSync(markerPath)) unlinkSync(markerPath);
	// The other component's marker may still be pending, so the directory
	// itself survives until both components have been restored. Once restored, the
	// empty-or-leftover `.previous/` tree is renamed to the discard area and deleted
	// asynchronously instead of blocking on a recursive delete.
	if (!(existsSync(join(previous, componentMarkerName("server"))) || existsSync(join(previous, componentMarkerName("web"))))) {
		discardTree(root, previous, "previous");
	}

	return restoredVersion;
}

export function readPreviousVersion(root: string, component: UpdateComponent): string {
	const marker = join(root, PREVIOUS_DIR, componentMarkerName(component));
	if (!existsSync(marker)) {
		throw new DomainError("validation", `No previous ${component} version is available to roll back to`, {
			code: "update.no_previous_version",
		});
	}

	return readFileSync(marker, "utf8").trim() || "";
}
