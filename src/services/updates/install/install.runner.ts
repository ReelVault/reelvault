import type { AdminUpdateRelease } from "@reelvault/sdk/common";

import { downloadArchive } from "@/plugins/catalog/plugin-package/download.fetcher";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { databaseMaintenanceService } from "@/services/admin/database/database-maintenance.service";
import { isPreviousVersionPresent, PENDING_DIR, STAGING_DIR, type UpdateComponent } from "@/services/updates/update-environment.utils";
import { updateHistoryService } from "@/services/updates/update-history.service";
import { checksumForFile } from "@/services/updates/update-release.utils";
import { readPreviousMetadata } from "@/services/updates/update-swap.utils";
import { detachCatching } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { assertChecksumMatches } from "@/utils/crypto/crypto.utils";
import { DomainError, errorCodeOf } from "@/utils/errors/domain.errors";
import { readResponseTextBounded } from "@/utils/filesystem/file.utils";
import { guardedFetch } from "@/utils/http/url-guard.utils";

import { applyServerUpdate, applyWebUpdate } from "./apply.service";
import { assertReleaseArchive } from "./preconditions.guard";
import type { UpdateInstallState } from "./update-install.types";
import {
	assertNotCancelled,
	CHECKSUM_LISTING_MAX_BYTES,
	checksumListingTooLarge,
	publishJobProgress,
	recordComponentFailure,
	removeScratchDirectories,
	setJob,
} from "./update-install.utils";

/** Release archives reach ~250 MB compressed (~1 GB uncompressed with ffmpeg). */
const MAX_ARCHIVE_BYTES = 1024 * MIB;
/** A slow line downloading the archive needs far more than the plugin default. */
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

/** An archive that passed its checksum. Its owner removes it with `cleanupDownload` once it is consumed. */
export type VerifiedDownload = Awaited<ReturnType<typeof downloadArchive>>;

/**
 * Runs one install from download to swap. A cancelled run leaves the running version alone; any other failure
 * is recorded against the component and its scratch files are removed. Never rejects into the detached caller.
 */
export async function runInstall(
	state: UpdateInstallState,
	target: UpdateComponent,
	release: AdminUpdateRelease,
	historyId: string | null,
): Promise<void> {
	try {
		// The backup takes seconds on a large database and depends on nothing the download produces,
		// so it runs while the archive downloads; the swap below still waits for both.
		const preCheck = target === "server" ? startPreUpdateCheck(state, historyId) : null;
		if (preCheck)
			detachCatching(preCheck, (error) => state.logger.debug("Pre-update database check failed while the download ran", { error }));
		const download = await downloadVerifiedArchive(state, target, release);
		try {
			if (target === "web") {
				// awaits: sequential — the history records success only after the update is applied
				await applyWebUpdate(state, download.filePath, release.version);
				await updateHistoryService.succeed(historyId);
			} else if (preCheck) {
				setJob(state, "verifying", 70, "database backup");
				const { note, backupFileName } = await preCheck;
				await applyServerUpdate(state, download.filePath, release.version, backupFileName);
				// The swap has set the restart state; the note stays on the job until the restarted server takes over.
				setJob(state, "restarting", 97, note);
				// The install work is done; the restarted server takes over the still-running job state.
				if (state.job) publishJobProgress(state.job, "completed", "restart scheduled", "completed");
			}
		} finally {
			await cleanupDownload(state, target, download);
		}
	} catch (error) {
		if (state.cancelController?.signal.aborted) {
			try {
				await finishCancelledInstall(state, `Update install for ${target}`, historyId);
			} catch (historyError) {
				state.logger.warn("Could not record the cancelled update", { target, error: historyError });
			}

			return;
		}

		const errorCode = errorCodeOf(error, "update.install_failed");
		recordComponentFailure(state, target, {
			errorCode,
			error,
			logMessage: `Update install for ${target} failed`,
			notifiedVersion: release.version,
		});
		// staging cleanup must never mask the original failure
		await removeScratchDirectories(state, [STAGING_DIR, PENDING_DIR]);
		try {
			await updateHistoryService.fail(historyId, errorCode);
		} catch (historyError) {
			// `runInstall` is detached: it must not reject into an unhandled rejection
			// because the status write failed after the original failure was logged.
			state.logger.warn("Could not record the failed update", { target, error: historyError });
		}
	}
}

/**
 * Downloads one component's archive and checks it against the release's SHA256SUMS.txt. An archive that fails the
 * check is removed here; a verified one is returned to the caller, which removes it once it is consumed.
 */
export async function downloadVerifiedArchive(
	state: UpdateInstallState,
	target: UpdateComponent,
	release: AdminUpdateRelease,
): Promise<VerifiedDownload> {
	const asset = assertReleaseArchive(release, target);
	const sumsAsset = release.assets.find((item) => item.name === "SHA256SUMS.txt");
	if (!sumsAsset) {
		throw new DomainError("validation", "Release assets are missing SHA256SUMS.txt", { code: "update.checksums_missing" });
	}

	setJob(state, "downloading", 10, asset.name, target);
	// The listing is tiny beside the archive, so fetch it while the archive downloads. The guard keeps a
	// listing that fails first from becoming an unhandled rejection when the download error wins below.
	const listing = fetchText(state, sumsAsset.url);
	detachCatching(listing);
	const download = await downloadArchive(asset.url, {
		maxBytes: MAX_ARCHIVE_BYTES,
		timeoutMs: DOWNLOAD_TIMEOUT_MS,
		signal: state.cancelController?.signal,
		fetcher: state.archiveFetcher,
		onProgress: (received, total) => {
			const percent = total > 0 ? 5 + Math.min(55, Math.round((received / total) * 55)) : 10;
			setJob(state, "downloading", percent, asset.name, target);
		},
	});

	try {
		setJob(state, "verifying", 65, "SHA256SUMS.txt", target);
		const expected = checksumForFile(await listing, asset.name);
		if (!expected) {
			throw new DomainError("validation", `SHA256SUMS.txt has no entry for ${asset.name}`, { code: "update.checksum_mismatch" });
		}
		assertChecksumMatches(download.checksum, expected, {
			checksum: true,
			code: "update.checksum_mismatch",
			message: "Downloaded release archive failed the SHA256 verification",
		});
		assertNotCancelled(state);
	} catch (error) {
		await cleanupDownload(state, target, download);
		throw error;
	}

	return download;
}

/** Removes a download's directory. A cleanup failure (EBUSY/EPERM on a Windows temp dir) must not turn an install into a failure. */
export async function cleanupDownload(state: UpdateInstallState, target: UpdateComponent, download: VerifiedDownload): Promise<void> {
	try {
		await download.cleanup();
	} catch (cleanupError) {
		state.logger.warn("Update download cleanup failed", { target, error: cleanupError });
	}
}

/** A cancelled install leaves the running version alone, removes its scratch files and records no failure. */
export async function finishCancelledInstall(state: UpdateInstallState, description: string, historyId: string | null): Promise<void> {
	state.logger.info(`${description} cancelled`);
	const job = state.job;
	state.job = null;
	if (job) publishJobProgress(job, "cancelled");
	// awaits: sequential — scratch is removed before the cancelled run is recorded
	await removeScratchDirectories(state, [STAGING_DIR, PENDING_DIR]);
	await updateHistoryService.cancel(historyId);
}

/** The pre-update check's outcome: the job note and the backup file now linked to the run and rollback point. */
export interface PreUpdateCheckResult {
	note: string;
	backupFileName: string;
}

/**
 * Copies the database and runs SQLite's quick check on the copy before any file is replaced.
 * A failed check stops the update here, so a damaged database is never upgraded. The backup is
 * linked to the history run as soon as it exists; the caller names it on the job when it awaits
 * this. An install starts it together with the download, because it depends on nothing the
 * download produces.
 */
function linkedPreviousBackupFileNames(root: string): string[] {
	const names: string[] = [];
	for (const component of ["server", "web"] as const) {
		if (!isPreviousVersionPresent(component, root)) continue;

		const linked = readPreviousMetadata(root, component).backupFileName;
		if (linked) names.push(linked);
	}

	return names;
}

export async function startPreUpdateCheck(state: UpdateInstallState, historyId: string | null = null): Promise<PreUpdateCheckResult> {
	// A rotation during this backup must not delete the backup linked to the rollback point
	// still available until the swap replaces it.
	const protectedFileNames = linkedPreviousBackupFileNames(state.root);
	// awaits: sequential — the backup exists before it is linked and the integrity check runs
	const backup = await databaseBackupService.createBackup({ kind: "pre_update", protectedFileNames });
	await updateHistoryService.recordBackup(historyId, backup.fileName);
	const integrity = await databaseMaintenanceService.checkIntegrity();
	if (!integrity.ok) {
		throw new DomainError("validation", "The database failed its integrity check, so the update was not installed", {
			code: "update.database_integrity_failed",
			params: { backup: backup.fileName },
		});
	}

	return { note: `database backup ${backup.fileName}, integrity check passed`, backupFileName: backup.fileName };
}

async function fetchText(state: UpdateInstallState, url: string): Promise<string> {
	const fetcher = state.archiveFetcher ?? guardedFetch;
	const response = await fetcher(url, { signal: AbortSignal.timeout(60_000) });
	if (!response.ok)
		throw new DomainError("validation", `Checksum listing download failed with HTTP ${response.status}`, {
			code: "update.checksums_missing",
		});

	return await readResponseTextBounded(response, CHECKSUM_LISTING_MAX_BYTES, checksumListingTooLarge);
}
