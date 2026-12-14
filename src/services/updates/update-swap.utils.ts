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
 * discards an earlier swap or rollback in the same process set aside. If the process stops before the detached delete finishes, the tree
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

/** Moves each live tree of the component into `.previous/`, recording the names actually moved. */
function moveLiveSetAside(input: {
	root: string;
	previous: string;
	stagedDir: string;
	component: UpdateComponent;
	rename: (oldPath: string, newPath: string) => void;
	movedAside: string[];
}): void {
	for (const name of componentNames(input.component)) {
		const source = join(input.root, name);
		if (!existsSync(source)) continue;
		if (name === "bin" && !existsSync(join(input.stagedDir, name))) continue;

		// A new update supersedes the previous rollback point: move the destination
		// to the discard area first, otherwise POSIX rename fails with ENOTEMPTY once
		// `.previous/<name>` exists from an earlier update. The rename is a single
		// syscall; the discarded tree is deleted asynchronously.
		discardTreeIfPresent(input.root, join(input.previous, name), name);
		input.rename(source, join(input.previous, name));
		input.movedAside.push(name);
	}
}

/** Moves the staged trees of the component into the install root, recording the names actually moved. */
function moveReleaseIn(input: {
	root: string;
	stagedDir: string;
	component: UpdateComponent;
	rename: (oldPath: string, newPath: string) => void;
	moved: string[];
}): void {
	for (const name of componentNames(input.component)) {
		const source = join(input.stagedDir, name);
		if (!existsSync(source)) continue;
		input.rename(source, join(input.root, name));
		input.moved.push(name);
	}
}

/**
 * Puts the named trees back from `.previous/` into the install root, each in its own attempt:
 * a failed rename neither skips the remaining trees nor replaces the error that sent the swap
 * here. Returns every failure so the caller can keep the original error as the cause.
 */
function restorePreviousSet(root: string, previous: string, names: readonly string[]): unknown[] {
	const failures: unknown[] = [];
	for (const name of names) {
		const backup = join(previous, name);
		if (!existsSync(backup)) continue;
		try {
			renameSync(backup, join(root, name));
		} catch (restoreError) {
			failures.push(restoreError);
		}
	}

	return failures;
}

/** Discards the named trees from the install root through the discard area; every failure is collected. */
function discardMovedTrees(root: string, names: readonly string[]): unknown[] {
	const failures: unknown[] = [];
	for (const name of names) {
		const source = join(root, name);
		if (!existsSync(source)) continue;
		try {
			discardTree(root, source, name);
		} catch (restoreError) {
			failures.push(restoreError);
		}
	}

	return failures;
}

/** Removes a version marker written for a swap being undone; the failure, if any, is returned for collection. */
function removeMarkerIfPresent(markerPath: string): unknown[] {
	try {
		if (existsSync(markerPath)) unlinkSync(markerPath);

		return [];
	} catch (error) {
		return [error];
	}
}

/** Rethrows the swap failure, or bundles it as the cause of every restore failure that followed it. */
function throwWithRestoreFailures(failures: readonly unknown[], message: string, cause: unknown): never {
	if (failures.length > 0) throw new AggregateError(failures, message, { cause });

	throw cause;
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

	const markerPath = join(previous, componentMarkerName(component));
	const movedAside: string[] = [];
	try {
		// The marker is written before the live set moves: its content is the version being
		// replaced, known up front, so a failure to write it leaves the install root untouched
		// instead of without its server files.
		writeFileSync(markerPath, replacedVersion);
		moveLiveSetAside({ root, previous, stagedDir, component, rename, movedAside });
	} catch (error) {
		// A live file that could not be moved aside leaves the others already moved: put them back.
		// The marker written for this attempt is removed so a restored root has no phantom
		// rollback point.
		const restoreFailures = [...restorePreviousSet(root, previous, movedAside), ...removeMarkerIfPresent(markerPath)];
		throwWithRestoreFailures(restoreFailures, "Restoring the previous set after a failed update also failed", error);
	}

	const moved: string[] = [];
	try {
		moveReleaseIn({ root, stagedDir, component, rename, moved });
	} catch (error) {
		// A failure mid-swap must not leave the install root without its server. The partly
		// moved-in release trees are renamed to the discard area (single syscalls) so the
		// previous set can be put back at once; their deletion runs asynchronously.
		const restoreFailures = [
			...discardMovedTrees(root, moved),
			...restorePreviousSet(root, previous, componentNames(component)),
			...removeMarkerIfPresent(markerPath),
		];
		throwWithRestoreFailures(restoreFailures, "Restoring the previous set after a failed update also failed", error);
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
	const backup = join(previous, "web");
	const markerPath = join(previous, componentMarkerName("web"));
	let movedAside = false;
	try {
		// The marker is written before the live dist moves aside, exactly as in the server
		// swap, so a failure to write it cannot leave the root without its web directory.
		writeFileSync(markerPath, replacedVersion);
		if (existsSync(current)) {
			// Same as the server swap: the latest update owns the rollback slot, and the
			// superseded snapshot is discarded by rename, deleted asynchronously.
			discardTreeIfPresent(root, backup, "web");
			renameSync(current, backup);
			movedAside = true;
		}
		renameSync(extractedDir, current);
	} catch (error) {
		// Put the previous dist back when it was moved aside. The marker written for this
		// attempt goes away with the restore, so no phantom rollback point survives.
		const restoreFailures = [
			...(movedAside ? discardMovedTrees(root, ["web"]) : []),
			...(movedAside ? restorePreviousSet(root, previous, ["web"]) : []),
			...removeMarkerIfPresent(markerPath),
		];
		throwWithRestoreFailures(restoreFailures, "Restoring the previous web dist after a failed update also failed", error);
	}
}

/** Names of the component whose previous tree exists in `.previous/` — the only names a rollback may displace. */
function previousBackupNames(root: string, component: UpdateComponent): string[] {
	const previous = join(root, PREVIOUS_DIR);

	return componentNames(component).filter((name) => existsSync(join(previous, name)));
}

/**
 * Refuses a rollback whose marker has no backed-up tree behind it. A marker is written before the live set
 * moves, so a process stopping in between (or a first web install with no live dist) can leave a marker with
 * no `.previous/` trees; rolling back then would discard live trees and restore nothing.
 */
export function assertPreviousVersionBackup(root: string, component: UpdateComponent): void {
	if (previousBackupNames(root, component).length === 0) {
		throw new DomainError("validation", `No previous ${component} version is available to roll back to`, {
			code: "update.no_previous_version",
		});
	}
}

/** Records the version a swap is about to replace, before any live tree moves. */
export function writePreviousVersionMarker(root: string, component: UpdateComponent, version: string): void {
	const previous = join(root, PREVIOUS_DIR);
	mkdirSync(previous, { recursive: true });
	writeFileSync(join(previous, componentMarkerName(component)), version);
}

/** Restores the `.previous/` set of `component`; the displaced version goes to `.update-discard/`. */
export function swapBackFromPrevious(root: string, component: UpdateComponent): string {
	const previous = join(root, PREVIOUS_DIR);
	const restoredVersion = readPreviousVersion(root, component);
	assertPreviousVersionBackup(root, component);

	for (const name of componentNames(component)) {
		const backup = join(previous, name);
		// Only a name with a backed-up tree is displaced: `bin/` of a `-full` install is never backed up
		// (a server archive carries none), so it stays live across the rollback exactly as across the update.
		if (!existsSync(backup)) continue;

		const current = join(root, name);
		// The displaced version goes through discardTree like every other discard: a unique
		// name plus asynchronous deletion, so a second rollback in the same process cannot
		// collide with the copy this rollback set aside.
		if (existsSync(current)) discardTree(root, current, name);

		renameSync(backup, join(root, name));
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
