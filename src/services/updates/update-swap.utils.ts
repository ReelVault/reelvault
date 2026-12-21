// blocks: ok-file — marker and version files are a few bytes; whole trees move by single-syscall renames, and recursive deletes go to .update-discard/ for asynchronous removal
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { contractVersionOf } from "@/config/version.constants";
import { detachCatching } from "@/utils/async/promise.utils";
import { DomainError, isMissingFile } from "@/utils/errors/domain.errors";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isValidSemver } from "@/utils/release/semver.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isRecord } from "@/utils/types/type.utils";

import {
	componentMarkerName,
	componentMetaMarkerName,
	componentNames,
	componentSwapMarkerName,
	DISCARD_DIR,
	PREVIOUS_DIR,
	type UpdateComponent,
} from "./update-environment.utils";

const logger = createLogger("UpdateSwap");

/** Facts about the backed-up previous version recorded beside its version marker. */
export interface PreviousComponentMetadata {
	version: string;
	apiContractVersion: string | null;
	schemaVersion: string | null;
	/** Pre-update database backup linked to this rollback point; null when none was taken. */
	backupFileName: string | null;
}

export type PreviousComponentMetadataInput = Partial<Omit<PreviousComponentMetadata, "version">>;

/** Rename seam and previous-version metadata for a component swap. */
export interface SwapIntoPlaceOptions {
	rename?: ((oldPath: string, newPath: string) => void) | undefined;
	metadata?: PreviousComponentMetadataInput | undefined;
}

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
	discardSetAsideTree(setAsideTree(root, source, label));
}

/** Renames a doomed tree into `.update-discard/` under a unique name; the caller owns its removal. */
function setAsideTree(
	root: string,
	source: string,
	label: string,
	rename: (oldPath: string, newPath: string) => void = renameSync,
): string {
	const discard = join(root, DISCARD_DIR);
	mkdirSync(discard, { recursive: true });
	discardSequence++;
	const target = join(discard, `${label}-${process.pid}-${discardSequence}`);
	rename(source, target);

	return target;
}

/** Deletes a tree set aside by {@link setAsideTree} without blocking the caller. */
function discardSetAsideTree(target: string): void {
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
		try {
			input.rename(source, join(input.root, name));
		} catch (error) {
			// A name the release does not carry is not a failure; the rename itself told us.
			if (isMissingFile(error)) continue;
			throw error;
		}
		input.moved.push(name);
	}
	// A staged release that vanished mid-swap moves nothing: the live set is already aside, and
	// continuing would clear the swap marker and report a successful update with nothing live.
	if (input.moved.length === 0) {
		throw new DomainError("validation", `The staged ${input.component} release has no files to move into place`, {
			code: "update.unexpected_layout",
		});
	}
}

/**
 * Puts the named trees back from `.previous/` into the install root, each in its own attempt:
 * a failed rename neither skips the remaining trees nor replaces the error that sent the swap
 * here. Returns every failure so the caller can keep the original error as the cause.
 */
function restorePreviousSet(
	root: string,
	previous: string,
	names: readonly string[],
	rename: (oldPath: string, newPath: string) => void = renameSync,
): unknown[] {
	const failures: unknown[] = [];
	for (const name of names) {
		const backup = join(previous, name);
		try {
			rename(backup, join(root, name));
		} catch (restoreError) {
			// A name that was never backed up (a -full install's bin/) is not a restore failure.
			if (isMissingFile(restoreError)) continue;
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
		try {
			discardTree(root, source, name);
		} catch (restoreError) {
			if (isMissingFile(restoreError)) continue;
			failures.push(restoreError);
		}
	}

	return failures;
}

/** Removes a marker written for a swap being undone; the failure, if any, is returned for collection. */
function removeMarkerIfPresent(markerPath: string): unknown[] {
	try {
		unlinkSync(markerPath);

		return [];
	} catch (error) {
		// The marker being gone already is the outcome the unlink wanted.
		if (isMissingFile(error)) return [];

		return [error];
	}
}

function markerPaths(previous: string, component: UpdateComponent): string[] {
	return [
		join(previous, componentMarkerName(component)),
		join(previous, componentMetaMarkerName(component)),
		join(previous, componentSwapMarkerName(component)),
	];
}

function removeComponentMarkers(previous: string, component: UpdateComponent): unknown[] {
	return markerPaths(previous, component).flatMap((path) => removeMarkerIfPresent(path));
}

function previousMetadataOf(replacedVersion: string, metadata?: PreviousComponentMetadataInput): PreviousComponentMetadata {
	const fallbackContract = isValidSemver(replacedVersion) ? contractVersionOf(replacedVersion) : null;

	return {
		version: replacedVersion,
		apiContractVersion: metadata?.apiContractVersion ?? fallbackContract,
		schemaVersion: metadata?.schemaVersion ?? null,
		backupFileName: metadata?.backupFileName ?? null,
	};
}

/** Writes the version marker, metadata and in-progress swap marker before any live tree moves. */
function writeSwapMarkers(
	previous: string,
	component: UpdateComponent,
	replacedVersion: string,
	metadata?: PreviousComponentMetadataInput,
): void {
	writeFileSync(join(previous, componentMarkerName(component)), replacedVersion);
	writeFileSync(join(previous, componentMetaMarkerName(component)), JSON.stringify(previousMetadataOf(replacedVersion, metadata)));
	writeFileSync(join(previous, componentSwapMarkerName(component)), "");
}

function clearSwapMarker(previous: string, component: UpdateComponent): void {
	const swapMarker = join(previous, componentSwapMarkerName(component));
	try {
		unlinkSync(swapMarker);
	} catch (error) {
		if (!isMissingFile(error)) throw error;
	}
}

/**
 * Drops the component's older rollback point before the new swap markers are written, so any
 * backup seen by recovery belongs to this swap and never an earlier update's stale tree.
 */
function clearPreviousSet(root: string, component: UpdateComponent): void {
	const previous = join(root, PREVIOUS_DIR);
	for (const name of componentNames(component)) discardTreeIfPresent(root, join(previous, name), name);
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
	options: SwapIntoPlaceOptions = {},
): void {
	const previous = join(root, PREVIOUS_DIR);
	const rename = options.rename ?? renameSync;
	mkdirSync(previous, { recursive: true });
	clearPreviousSet(root, component);

	const movedAside: string[] = [];
	try {
		// The markers are written before the live set moves: their content is the version being
		// replaced, known up front, so a failure to write them leaves the install root untouched
		// instead of without its server files.
		writeSwapMarkers(previous, component, replacedVersion, options.metadata);
		moveLiveSetAside({ root, previous, stagedDir, component, rename, movedAside });
	} catch (error) {
		// A live file that could not be moved aside leaves the others already moved: put them back.
		// The markers written for this attempt are removed only once the set is restored; while a
		// tree is still displaced they are the only record of the rollback point a retry restores.
		const restoreFailures = restorePreviousSet(root, previous, movedAside, rename);
		if (restoreFailures.length === 0) restoreFailures.push(...removeComponentMarkers(previous, component));
		throwWithRestoreFailures(restoreFailures, "Restoring the previous set after a failed update also failed", error);
	}

	const moved: string[] = [];
	try {
		moveReleaseIn({ root, stagedDir, component, rename, moved });
		clearSwapMarker(previous, component);
	} catch (error) {
		// A failure mid-swap must not leave the install root without its server. The partly
		// moved-in release trees are renamed to the discard area (single syscalls) so the
		// previous set can be put back at once; their deletion runs asynchronously.
		const restoreFailures = [...discardMovedTrees(root, moved), ...restorePreviousSet(root, previous, componentNames(component), rename)];
		if (restoreFailures.length === 0) restoreFailures.push(...removeComponentMarkers(previous, component));
		throwWithRestoreFailures(restoreFailures, "Restoring the previous set after a failed update also failed", error);
	}
}

/**
 * Swaps the extracted web dist in directly: the zip root IS the new `web/`.
 * The old directory moves to `.previous/web` for a component rollback.
 */
export function swapWebDirectory(
	root: string,
	extractedDir: string,
	replacedVersion: string,
	metadata?: PreviousComponentMetadataInput,
): void {
	const previous = join(root, PREVIOUS_DIR);
	mkdirSync(previous, { recursive: true });
	clearPreviousSet(root, "web");

	const current = join(root, "web");
	const backup = join(previous, "web");
	let movedAside = false;
	try {
		// The markers are written before the live dist moves aside, exactly as in the server
		// swap, so a failure to write them cannot leave the root without its web directory.
		writeSwapMarkers(previous, "web", replacedVersion, metadata);
		if (existsSync(current)) {
			// Same as the server swap: the latest update owns the rollback slot.
			renameSync(current, backup);
			movedAside = true;
		}
		renameSync(extractedDir, current);
		clearSwapMarker(previous, "web");
	} catch (error) {
		// Put the previous dist back when it was moved aside. The markers written for this
		// attempt are removed only once the dist is back, so a failed restore keeps its record.
		const restoreFailures = [
			...(movedAside ? discardMovedTrees(root, ["web"]) : []),
			...(movedAside ? restorePreviousSet(root, previous, ["web"]) : []),
		];
		if (restoreFailures.length === 0) restoreFailures.push(...removeComponentMarkers(previous, "web"));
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

/** Restores the `.previous/` set of `component`; the displaced version goes to `.update-discard/`. */
export function swapBackFromPrevious(
	root: string,
	component: UpdateComponent,
	rename: (oldPath: string, newPath: string) => void = renameSync,
): string {
	const previous = join(root, PREVIOUS_DIR);
	const restoredVersion = readPreviousVersion(root, component);
	assertPreviousVersionBackup(root, component);

	for (const name of componentNames(component)) {
		const backup = join(previous, name);
		// Only a name with a backed-up tree is displaced: `bin/` of a `-full` install is never backed up
		// (a server archive carries none), so it stays live across the rollback exactly as across the update.
		if (!existsSync(backup)) continue;

		const current = join(root, name);
		// The displaced version is set aside under a unique name (one rename, so a second
		// rollback in the same process cannot collide) and deleted asynchronously only after
		// the restore went through: a failed restore puts it back instead of leaving the
		// install without its live tree.
		let displaced: string | null = null;
		if (existsSync(current)) displaced = setAsideTree(root, current, name, rename);
		try {
			rename(backup, join(root, name));
		} catch (restoreError) {
			if (displaced) {
				try {
					renameSync(displaced, current);
				} catch (putBackError) {
					throw new AggregateError(
						[restoreError, putBackError],
						"Restoring the previous set failed and the displaced tree could not be put back",
						{ cause: putBackError },
					);
				}
			}
			throw restoreError;
		}
		if (displaced) discardSetAsideTree(displaced);
	}
	// A few marker files: single unlinks, not tree deletes.
	for (const markerPath of markerPaths(previous, component)) {
		try {
			unlinkSync(markerPath);
		} catch (error) {
			if (!isMissingFile(error)) throw error;
		}
	}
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
	let contents: string;
	try {
		contents = readFileSync(marker, "utf8");
	} catch (error) {
		if (!isMissingFile(error)) throw error;
		throw new DomainError("validation", `No previous ${component} version is available to roll back to`, {
			code: "update.no_previous_version",
			cause: error,
		});
	}

	return contents.trim() || "";
}

/**
 * Metadata of the rollback point. Older markers have only the plain version
 * file, so the contract is derived from that version and unrecorded fields stay
 * null instead of failing the preview.
 */
export function readPreviousMetadata(root: string, component: UpdateComponent): PreviousComponentMetadata {
	const version = readPreviousVersion(root, component);
	const metaPath = join(root, PREVIOUS_DIR, componentMetaMarkerName(component));
	let parsed: unknown = null;
	try {
		// Older markers have no metadata beside them: the read itself says whether it is there.
		parsed = safeParseJson(readFileSync(metaPath, "utf8"));
	} catch {
		parsed = null;
	}

	const record = isRecord(parsed) ? parsed : {};
	const storedContract =
		typeof record.apiContractVersion === "string" && isValidSemver(record.apiContractVersion) ? record.apiContractVersion : null;
	const storedSchema = typeof record.schemaVersion === "string" && record.schemaVersion.length > 0 ? record.schemaVersion : null;
	const storedBackup = typeof record.backupFileName === "string" && record.backupFileName.length > 0 ? record.backupFileName : null;

	return {
		version,
		apiContractVersion: storedContract ?? (isValidSemver(version) ? contractVersionOf(version) : null),
		schemaVersion: storedSchema,
		backupFileName: storedBackup,
	};
}
