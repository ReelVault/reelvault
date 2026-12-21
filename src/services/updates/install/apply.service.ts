// blocks: ok-file — reads one package.json during an update; staging deletes use the async removeTree
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { SERVER_VERSION } from "@/config/version.constants";
import { extractArchiveInWorker } from "@/plugins/catalog/plugin-package/plugin-package-extract.runner";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import {
	PENDING_DIR,
	readInstalledServerVersion,
	readInstalledWebVersionRecord,
	STAGING_DIR,
} from "@/services/updates/update-environment.utils";
import { swapIntoPlace, swapWebDirectory } from "@/services/updates/update-swap.utils";
import { GIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTree } from "@/utils/filesystem/directory.utils";

import type { UpdateInstallState } from "./update-install.types";
import { assertNotCancelled, publishJobProgress, setJob } from "./update-install.utils";

const MAX_UNCOMPRESSED_BYTES = 2 * GIB;
/** Server archives include a bundled runtime and FFmpeg; extraction may legitimately take much longer. */
const UPDATE_EXTRACT_TIMEOUT_MS = 2 * 60 * 60_000;

/**
 * The web dist is static — swapping the directory makes it live immediately
 * (index.html is served no-cache and re-read on change), no restart needed.
 */
export async function applyWebUpdate(state: UpdateInstallState, archivePath: string, version: string): Promise<void> {
	const stagingRoot = join(state.root, STAGING_DIR);
	setJob(state, "extracting", 75, null);
	// The web zip carries the dist contents at its root — the extraction
	// directory itself becomes the new `web/`.
	await extractWebRelease(archivePath, stagingRoot, state.cancelController?.signal);

	assertNotCancelled(state);
	setJob(state, "swapping", 90, null);
	const replacedWebVersion = swapStagedWebRelease(state, stagingRoot);

	const job = state.job;
	state.job = null;
	if (job) publishJobProgress(job, "completed", null, "completed");
	state.logger.info(`Web UI updated to ${version} — live without a restart`, { previousVersion: replacedWebVersion });
}

/**
 * Stages a web release for a combined install. It extracts beside the server's staging directory, so the two
 * releases never share one. Returns the directory holding the dist.
 */
export async function stageWebRelease(state: UpdateInstallState, archivePath: string): Promise<string> {
	const stagedDir = join(state.root, STAGING_DIR, "web");
	await extractWebRelease(archivePath, stagedDir, state.cancelController?.signal);

	return stagedDir;
}

/** Swaps a staged web release in, live without a restart. Returns the version it replaced. */
export function swapStagedWebRelease(state: UpdateInstallState, stagedDir: string, backupFileName: string | null = null): string {
	const previous = readInstalledWebVersionRecord(state.root);
	const replacedWebVersion = previous?.version ?? "";
	swapWebDirectory(state.root, stagedDir, replacedWebVersion, {
		apiContractVersion: previous?.apiContractVersion ?? null,
		backupFileName,
	});

	return replacedWebVersion;
}

export async function applyServerUpdate(
	state: UpdateInstallState,
	archivePath: string,
	version: string,
	backupFileName: string | null = null,
): Promise<void> {
	// Read before any swap: on Windows the post-exit script records this version as the rollback
	// marker when it performs the swap, so the marker is born together with the backed-up trees.
	const replacedVersion = installedServerVersion(state);
	if (process.platform === "win32") {
		// Running executables lock their files: extract now, swap after exit.
		assertNotCancelled(state);
		setJob(state, "swapping", 85, null);
		const stagedApp = await stageServerRelease(state, archivePath);
		// Swaps nothing itself on Windows; the post-exit script performs the swap and its marker.
		await swapStagedServerRelease(state, stagedApp, backupFileName);

		setJob(state, "restarting", 97, null);
		state.restartScheduler.scheduleRestart(state.root, replacedVersion);
	} else {
		setJob(state, "extracting", 75, null);
		const stagedApp = await stageServerRelease(state, archivePath);

		assertNotCancelled(state);
		setJob(state, "swapping", 90, null);
		await swapStagedServerRelease(state, stagedApp, backupFileName);

		setJob(state, "restarting", 97, null);
		state.restartScheduler.scheduleRestart(state.root, replacedVersion);
	}

	state.logger.info(`Server updated to ${version} — restarting`);
}

/**
 * Stages a server release for its swap. On POSIX it extracts beside the web staging directory and swaps in place. On
 * Windows it extracts to the pending directory, because the running executables stay locked until the post-exit script
 * swaps them. Returns the extracted application directory.
 */
export async function stageServerRelease(state: UpdateInstallState, archivePath: string): Promise<string> {
	const destination = process.platform === "win32" ? join(state.root, PENDING_DIR) : join(state.root, STAGING_DIR, "server");

	return await extractServerRelease(archivePath, destination, state.cancelController?.signal);
}

/**
 * Swaps a staged server release in place (POSIX) and removes the staging directory. On Windows it swaps
 * nothing and records nothing — the post-exit script performs the swap and writes the replaced-version
 * marker at that moment, so a failure between staging and the script (a throwing scheduler, a stopped
 * process) cannot leave a marker describing trees the swap never made — and returns false. The staging
 * removal is awaited asynchronously after the swap, so the event loop stays free while the tree is deleted and
 * the restart is only scheduled once the scratch directory is gone.
 */
export async function swapStagedServerRelease(
	state: UpdateInstallState,
	stagedApp: string,
	backupFileName: string | null = null,
): Promise<boolean> {
	if (process.platform === "win32") return false;

	swapIntoPlace(state.root, stagedApp, "server", installedServerVersion(state), {
		metadata: {
			schemaVersion: currentSchemaVersion(),
			backupFileName,
		},
	});
	// The swap is the commit point. A staging directory that cannot be removed is left for the next start, and
	// must not roll back a server that already runs the new files.
	try {
		await removeTree(join(state.root, STAGING_DIR));
	} catch (error) {
		state.logger.warn("Could not remove the update staging directory", { error });
	}

	return true;
}

/** Latest applied migration tag at swap time, or null when the database is not open (unit fixtures). */
function currentSchemaVersion(): string | null {
	try {
		return databaseMaintenanceRepository.getAppliedMigrationTags().at(-1) ?? null;
	} catch {
		// Database unavailable (test fixture before boot) — schema stays unrecorded.
		return null;
	}
}

/** Server archives keep the classic `ReelVault/` layout minus `web/`. */
export function assertServerStagedLayout(stagedApp: string): void {
	if (!existsSync(join(stagedApp, "server", "package.json"))) {
		throw new DomainError("validation", "The extracted release archive has an unexpected layout", { code: "update.unexpected_layout" });
	}
}

/**
 * The version of the installed server layout, read from its package.json —
 * the rollback marker must describe what is being replaced, not the running
 * process (which normally matches, but the layout is the source of truth).
 */
export function installedServerVersion(state: UpdateInstallState): string {
	return readInstalledServerVersion(state.root) ?? SERVER_VERSION;
}

/** Extracts a server release into `destination` and checks its layout. Returns the extracted application directory. */
async function extractServerRelease(archivePath: string, destination: string, signal?: AbortSignal): Promise<string> {
	await extractArchive(archivePath, destination, signal);
	const stagedApp = join(destination, "ReelVault");
	assertServerStagedLayout(stagedApp);

	return stagedApp;
}

/** Extracts a web release into `destination`, which must then hold the dist's `index.html`. */
async function extractWebRelease(archivePath: string, destination: string, signal?: AbortSignal): Promise<void> {
	await extractArchive(archivePath, destination, signal);
	if (!existsSync(join(destination, "index.html"))) {
		throw new DomainError("validation", "The extracted web release has an unexpected layout", { code: "update.unexpected_layout" });
	}
}

/** Extracts a release archive into an emptied directory, within the update's size and time limits. */
async function extractArchive(archivePath: string, destination: string, signal?: AbortSignal): Promise<void> {
	await removeTree(destination);
	mkdirSync(destination, { recursive: true });
	await extractArchiveInWorker(archivePath, destination, MAX_UNCOMPRESSED_BYTES, UPDATE_EXTRACT_TIMEOUT_MS, signal);
}
