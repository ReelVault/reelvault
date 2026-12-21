import { existsSync, readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { AdminUpdateAsset, AdminUpdateRelease } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { resolveWebVersion } from "@/config/server/web-dist.utils";
import { contractVersionOf, SERVER_VERSION } from "@/config/version.constants";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { updateCheckService } from "@/services/updates/update-check.service";
import { compareContracts } from "@/services/updates/update-contract.utils";
import {
	isPreviousVersionPresent,
	PREVIOUS_DIR,
	readInstalledWebVersion,
	type UpdateComponent,
} from "@/services/updates/update-environment.utils";
import { findReleaseAsset, releaseAssetName } from "@/services/updates/update-release.utils";
import { timeoutSignal } from "@/utils/async/cancellation.utils";
import { detachCatching, withTimeout } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { getFileStats, statfsWithTimeout } from "@/utils/filesystem/file.utils";
import { isNewerVersion, minServerVersionError } from "@/utils/release/semver.utils";

import type { UpdateInstallState } from "./update-install.types";

/**
 * The download, its unpacked copy and the swap sit side by side on the disk, and an archive expands
 * about four times, so an install needs this many times its archive's size free.
 */
const DISK_HEADROOM_FACTOR = 5;
/** One free-space reading's deadline: a dead install mount must not wedge the preconditions forever. */
const DISK_STATFS_TIMEOUT_MS = 2_000;

interface DiskStatfs {
	bsize: number;
	bavail: number;
}

type DiskStatfsReader = (path: string) => Promise<DiskStatfs>;

const defaultDiskStatfsReader: DiskStatfsReader = (target) => statfsWithTimeout(target, DISK_STATFS_TIMEOUT_MS);

/**
 * The last `.previous/` measurement and the swap state it described. A preview, its confirm
 * re-preview and the start of the install run the guard three times; the tree is walked again
 * only after a swap or rollback changed it (the directory's mtime moves on every rename,
 * marker write and unlink), or for another install root. One entry: one install root per process.
 */
let previousTreeMeasurement: { root: string; signature: number | null; bytes: number } | null = null;

/** Cheap swap-state signature: `.previous` changes on every swap, rollback and marker write. */
async function previousTreeSignature(root: string): Promise<number | null> {
	const stats = await getFileStats(join(root, PREVIOUS_DIR)).catch(() => null);

	return stats?.mtimeMs ?? null;
}

/**
 * Bytes held by the previous rollback trees the update must keep until the swap discards them.
 * The walk stops at its next entry once `signal` aborts, so a walk that ran past its deadline
 * does not keep statting the tree while the download runs.
 */
async function directoryBytes(directory: string, signal: AbortSignal): Promise<number> {
	const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
	let bytes = 0;
	for (const entry of entries) {
		signal.throwIfAborted();
		const path = join(directory, entry.name);
		if (entry.isDirectory()) bytes += await directoryBytes(path, signal);
		else if (entry.isFile()) bytes += (await getFileStats(path))?.size ?? 0;
	}

	return bytes;
}

/** Bytes of `.previous/`, walked once per swap state and kept until the state changes. */
async function measurePreviousTree(root: string, timeoutMs: number): Promise<number> {
	const signature = await previousTreeSignature(root);
	const cached = previousTreeMeasurement;
	if (cached?.root === root && cached.signature === signature) return cached.bytes;

	const signal = timeoutSignal(timeoutMs);
	const walk = directoryBytes(join(root, PREVIOUS_DIR), signal);
	// The deadline below may win the race; the aborted walk's rejection is then owned here.
	detachCatching(walk);
	const bytes = await withTimeout(walk, timeoutMs, `measure ${PREVIOUS_DIR}`);
	// A swap during the walk changed the tree under it: keep the result only for the state it measured.
	if ((await previousTreeSignature(root)) === signature) previousTreeMeasurement = { root, signature, bytes };

	return bytes;
}

/** Free bytes on the volume holding `path`, or null when the reading cannot answer within the deadline. */
async function freeBytesAt(path: string, readStatfs: DiskStatfsReader, timeoutMs: number): Promise<number | null> {
	// Bounded here as well as in the default reader, so a reading that never
	// settles reads as unavailable (the `catch` below), exactly like a failure.
	const stats = await withTimeout(readStatfs(path), timeoutMs, `statfs ${path}`).catch(() => null);

	return stats ? stats.bavail * stats.bsize : null;
}

/** Free bytes on the volume the archives download into; `tasks/` is created by the first download, so before that its data root is measured. */
async function dataRootFreeBytes(readStatfs: DiskStatfsReader, timeoutMs: number): Promise<number | null> {
	const tasks = serverConfig.paths.tasks;
	const root = (await getFileStats(tasks).catch(() => null)) ? tasks : dirname(tasks);

	return await freeBytesAt(root, readStatfs, timeoutMs);
}

function insufficientDiskSpace(requiredBytes: number, freeBytes: number): DomainError {
	return new DomainError("validation", "The disk does not have enough free space for this update", {
		code: "update.insufficient_disk_space",
		params: { requiredBytes, freeBytes },
	});
}

/** Refuses an install whose archives, unpacked, the disk cannot hold. The bytes are the archives' sizes, before headroom. */
export async function assertFreeSpaceFor(
	state: UpdateInstallState,
	archiveBytes: number,
	readStatfs: DiskStatfsReader = defaultDiskStatfsReader,
	timeoutMs: number = DISK_STATFS_TIMEOUT_MS,
): Promise<void> {
	// The install needs room beside the running version, and the archive downloads under the data
	// root, which can be another filesystem: the three readings are independent, so they overlap.
	const [installFreeBytes, dataFreeBytes, previousBytes] = await Promise.all([
		freeBytesAt(state.root, readStatfs, timeoutMs),
		dataRootFreeBytes(readStatfs, timeoutMs),
		measurePreviousTree(state.root, timeoutMs).catch(() => 0),
	]);
	// Free space cannot be read on the install root; a disk that fills up still fails the install loudly.
	if (installFreeBytes === null) return;

	const requiredBytes = archiveBytes * DISK_HEADROOM_FACTOR + previousBytes;
	if (installFreeBytes < requiredBytes) throw insufficientDiskSpace(requiredBytes, installFreeBytes);

	// The archive alone must fit where it is downloaded, even when the install root is another disk.
	if (dataFreeBytes !== null && dataFreeBytes < archiveBytes) throw insufficientDiskSpace(archiveBytes, dataFreeBytes);
}

/** Refuses an install the disk cannot hold, before anything is downloaded. */
export async function assertDiskSpace(state: UpdateInstallState, target: UpdateComponent, release: AdminUpdateRelease): Promise<void> {
	// A missing archive is rejected by assertReleaseArchive before this check.
	const asset = findReleaseAsset(release, target);
	if (!asset) return;

	await assertFreeSpaceFor(state, asset.size);
}

/** One install or rollback at a time: refuses while a job is still on the state. */
export function assertNoJobRunning(state: UpdateInstallState): void {
	if (state.job) throw new DomainError("conflict", "An update is already in progress", { code: "update.install_already_running" });
}

export function assertInstallSupported(state: UpdateInstallState): void {
	if (state.installType !== "archive") {
		throw new DomainError(
			"validation",
			state.installType === "docker"
				? "Docker installs are updated by pulling a new image"
				: "Self-update is unavailable for this install type",
			{ code: "update.install_unsupported_install_type" },
		);
	}
	assertNoJobRunning(state);
}

/** A release whose archives have not been uploaded yet must not start a download job. Returns the component's archive. */
export function assertReleaseArchive(release: AdminUpdateRelease, target: UpdateComponent): AdminUpdateAsset {
	const asset = findReleaseAsset(release, target);
	if (asset) return asset;

	const assetName = releaseAssetName(target, release.version);
	throw new DomainError("validation", `Release ${release.version} has no archive for this component (${assetName})`, {
		code: "update.asset_missing",
		params: { version: release.version, assetName },
	});
}

/** Migration tags shipped by the previous server tree, or null when that tree carries no readable migration folder. */
function previousServerMigrationTags(root: string): string[] | null {
	const migrationsDir = join(root, PREVIOUS_DIR, "server", "src", "integrations", "drizzle-orm", "migrations");
	if (!existsSync(migrationsDir)) return null;

	// blocks: ok — lists the small migration-folder names of the previous server tree
	return readdirSync(migrationsDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && existsSync(join(migrationsDir, entry.name, "migration.sql")))
		.map((entry) => entry.name)
		.toSorted();
}

/**
 * A server rollback can only boot when the previous binary knows every migration tag the live
 * database already carries. Refuse early with the schema-newer code instead of swapping files
 * and leaving the service in a restart loop; the pre-update backup or a newer release is the way out.
 */
function assertRollbackSchemaCompatible(root: string): void {
	const previousTags = previousServerMigrationTags(root);
	if (previousTags === null) return;

	const known = new Set(previousTags);
	const unknownTags = databaseMaintenanceRepository.getAppliedMigrationTags().filter((tag) => !known.has(tag));
	if (unknownTags.length === 0) return;

	throw new DomainError("validation", "The database schema is newer than the previous server version; restore a backup first", {
		code: "database.schema_newer",
		params: { unknownTags: unknownTags.join(", "), unknownTagCount: unknownTags.length },
	});
}

export function assertRollbackPreconditions(state: UpdateInstallState, target: UpdateComponent): void {
	if (state.installType !== "archive") {
		throw new DomainError("validation", "Rollback is only available for archive installs", {
			code: "update.install_unsupported_install_type",
		});
	}
	assertNoJobRunning(state);
	if (!isPreviousVersionPresent(target, state.root)) {
		throw new DomainError("validation", `No previous ${target} version is available to roll back to`, {
			code: "update.no_previous_version",
		});
	}
	if (target === "server") assertRollbackSchemaCompatible(state.root);
}

/**
 * A server restart ends every stream, so a server install or rollback waits until none play, unless the
 * caller forces it. A web swap is live without a restart and is never held back.
 */
export function assertNoActiveStreams(state: UpdateInstallState, target: UpdateComponent, force: boolean): void {
	if (target !== "server" || force) return;

	const activeStreams = state.countActiveStreams();
	if (activeStreams > 0) {
		throw new DomainError("conflict", "A server update is blocked while streams are active", {
			code: "update.blocked_active_streams",
			params: { activeStreams },
		});
	}
}

/** The newest release of a component, or a refusal when the update check did not find one. */
function releaseOrRefuse(release: AdminUpdateRelease | null, target: UpdateComponent): AdminUpdateRelease {
	if (release) return release;

	throw new DomainError("validation", `No ${target} release information is available — check for updates first`, {
		code: "update.no_release_info",
	});
}

/** Refuses a component whose installed version already matches or passes the release. */
function assertNewerThanInstalled(state: UpdateInstallState, target: UpdateComponent, release: AdminUpdateRelease): void {
	if (target === "server") {
		if (!isNewerVersion(release.version, SERVER_VERSION)) {
			throw new DomainError("validation", `ReelVault server ${SERVER_VERSION} is already up to date`, { code: "update.up_to_date" });
		}

		return;
	}

	const webVersion = readInstalledWebVersion(state.root) ?? resolveWebVersion();
	if (!(webVersion && isNewerVersion(release.version, webVersion))) {
		throw new DomainError("validation", `The web UI ${webVersion ?? "(version unknown)"} is already up to date`, {
			code: "update.up_to_date",
		});
	}
}

export async function assertNewerReleaseAvailable(state: UpdateInstallState, target: UpdateComponent): Promise<AdminUpdateRelease> {
	await updateCheckService.checkLatest(true);
	const checkState = updateCheckService.getState();
	const release = releaseOrRefuse(target === "server" ? checkState.serverLatest : checkState.webLatest, target);
	assertNewerThanInstalled(state, target, release);

	if (target === "web") {
		// The web release declares the oldest server it works with. The UI only warns;
		// this is the actual gate, so the API and dashboard cannot bypass it.
		const versionError = minServerVersionError(release.minServerVersion, `Web UI ${release.version}`, "update.server_too_old");
		if (versionError) throw versionError;
	}

	assertReleaseArchive(release, target);

	return release;
}

/** A combined install runs the web release on the server it installs alongside, so the gate checks that target server. */
function assertServerMeetsWebRequirement(webRelease: AdminUpdateRelease, serverVersion: string): void {
	const { minServerVersion } = webRelease;
	if (!(minServerVersion && isNewerVersion(minServerVersion, serverVersion))) return;

	throw new DomainError(
		"validation",
		`Web UI ${webRelease.version} requires server ${minServerVersion} or newer; the server release is ${serverVersion}`,
		{ code: "update.server_too_old" },
	);
}

/**
 * A combined install pairs the two releases, so they must speak one API contract or the UI is left behind. A contract is
 * the release's major.minor, so a patch release (server 1.5.2 with web 1.5.0) still matches.
 */
export function assertSameApiContract(serverVersion: string, webVersion: string): void {
	const serverContract = contractVersionOf(serverVersion);
	const webContract = contractVersionOf(webVersion);
	if (compareContracts(serverContract, webContract) === "matching") return;

	throw new DomainError(
		"validation",
		`The server release ${serverVersion} and the web release ${webVersion} speak different API contracts; install them separately`,
		{ code: "update.contract_mismatch", params: { serverContract, webContract } },
	);
}

/** One component a combined install replaces: its release and the archive it downloads. */
export interface InstallAllComponent {
	release: AdminUpdateRelease;
	asset: AdminUpdateAsset;
}

export interface InstallAllReleases {
	server: InstallAllComponent;
	web: InstallAllComponent;
}

/**
 * Refuses a combined install that would not run as one: both components must be newer than what is installed,
 * both archives must be present, the web release must work with the server it installs alongside, both releases
 * must speak one API contract, and the disk must hold both archives. A server restart ends every stream, so
 * streams are checked unless the caller forces the install.
 */
export async function assertInstallAllReleases(state: UpdateInstallState, force: boolean): Promise<InstallAllReleases> {
	assertInstallSupported(state);
	assertNoActiveStreams(state, "server", force);
	await updateCheckService.checkLatest(true);
	const checkState = updateCheckService.getState();
	const serverRelease = releaseOrRefuse(checkState.serverLatest, "server");
	const webRelease = releaseOrRefuse(checkState.webLatest, "web");
	assertNewerThanInstalled(state, "server", serverRelease);
	assertNewerThanInstalled(state, "web", webRelease);
	const server: InstallAllComponent = { release: serverRelease, asset: assertReleaseArchive(serverRelease, "server") };
	const web: InstallAllComponent = { release: webRelease, asset: assertReleaseArchive(webRelease, "web") };
	assertServerMeetsWebRequirement(webRelease, serverRelease.version);
	assertSameApiContract(serverRelease.version, webRelease.version);
	await assertFreeSpaceFor(state, server.asset.size + web.asset.size);

	return { server, web };
}
