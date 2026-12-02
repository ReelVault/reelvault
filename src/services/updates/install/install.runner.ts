import type { AdminUpdateRelease } from "@reelvault/sdk/common";
import { downloadArchive } from "@/plugins/catalog/plugin-package/download.fetcher";
import { databaseBackupService } from "@/services/admin/database-backup.service";
import { databaseMaintenanceService } from "@/services/admin/database-maintenance.service";
import { PENDING_DIR, STAGING_DIR, type UpdateComponent } from "@/services/updates/update-environment.utils";
import { updateHistoryService } from "@/services/updates/update-history.service";
import { checksumForFile, findReleaseAsset, releaseAssetName } from "@/services/updates/update-release.utils";
import { MIB } from "@/utils/bytes.utils";
import { assertChecksumMatches } from "@/utils/crypto.utils";
import { DomainError, errorCodeOf } from "@/utils/domain.errors";
import { guardedFetch } from "@/utils/url-guard.utils";
import { applyServerUpdate, applyWebUpdate } from "./apply.service";
import type { UpdateInstallState } from "./shared.types";
import { assertNotCancelled, publishJobProgress, recordComponentFailure, removeScratchDirectories, setJob } from "./shared.utils";

/** Release archives reach ~250 MB compressed (~1 GB uncompressed with ffmpeg). */
const MAX_ARCHIVE_BYTES = 1024 * MIB;
/** A slow line downloading the archive needs far more than the plugin default. */
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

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
		const asset = findReleaseAsset(release, target);
		if (!asset) {
			const assetName = releaseAssetName(target, release.version);
			throw new DomainError("validation", `Release ${release.version} has no archive for this component (${assetName})`, {
				code: "update.asset_missing",
				params: { version: release.version, assetName },
			});
		}
		const assetName = asset.name;
		const sumsAsset = release.assets.find((item) => item.name === "SHA256SUMS.txt");
		if (!sumsAsset) {
			throw new DomainError("validation", "Release assets are missing SHA256SUMS.txt", { code: "update.checksums_missing" });
		}

		setJob(state, "downloading", 10, assetName);
		const download = await downloadArchive(asset.url, {
			maxBytes: MAX_ARCHIVE_BYTES,
			timeoutMs: DOWNLOAD_TIMEOUT_MS,
			signal: state.cancelController?.signal,
			fetcher: state.archiveFetcher,
			onProgress: (received, total) => {
				const percent = total > 0 ? 5 + Math.min(55, Math.round((received / total) * 55)) : 10;
				setJob(state, "downloading", percent, assetName);
			},
		});

		try {
			setJob(state, "verifying", 65, "SHA256SUMS.txt");
			const expected = checksumForFile(await fetchText(state, sumsAsset.url), assetName);
			if (!expected) {
				throw new DomainError("validation", `SHA256SUMS.txt has no entry for ${assetName}`, { code: "update.checksum_mismatch" });
			}
			assertChecksumMatches(download.checksum, expected, {
				checksum: true,
				code: "update.checksum_mismatch",
				message: "Downloaded release archive failed the SHA256 verification",
			});
			assertNotCancelled(state);

			if (target === "web") {
				// awaits: sequential — the history records success only after the update is applied
				await applyWebUpdate(state, download.filePath, release.version);
				await updateHistoryService.succeed(historyId);
			} else {
				// awaits: sequential — the pre-update check runs before the update is applied
				const note = await preUpdateCheck(state);
				await applyServerUpdate(state, download.filePath, release.version);
				// The swap has set the restart state; the note stays on the job until the restarted server takes over.
				setJob(state, "restarting", 97, note);
				// The install work is done; the restarted server takes over the still-running job state.
				if (state.job) publishJobProgress(state.job, "completed", "restart scheduled", "completed");
			}
		} finally {
			// A cleanup failure (EBUSY/EPERM on a Windows temp dir) must not turn a
			// successful install into a recorded failure.
			try {
				await download.cleanup();
			} catch (cleanupError) {
				state.logger.warn("Update download cleanup failed", { target, error: cleanupError });
			}
		}
	} catch (error) {
		if (state.cancelController?.signal.aborted) {
			try {
				await finishCancelledInstall(state, target, historyId);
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
		removeScratchDirectories(state, [STAGING_DIR, PENDING_DIR]);
		try {
			await updateHistoryService.fail(historyId, errorCode);
		} catch (historyError) {
			// `runInstall` is detached: it must not reject into an unhandled rejection
			// because the status write failed after the original failure was logged.
			state.logger.warn("Could not record the failed update", { target, error: historyError });
		}
	}
}

/** A cancelled install leaves the running version alone, removes its scratch files and records no failure. */
async function finishCancelledInstall(state: UpdateInstallState, target: UpdateComponent, historyId: string | null): Promise<void> {
	state.logger.info(`Update install for ${target} cancelled`);
	const job = state.job;
	state.job = null;
	if (job) publishJobProgress(job, "cancelled");
	removeScratchDirectories(state, [STAGING_DIR, PENDING_DIR]);
	await updateHistoryService.cancel(historyId);
}

/**
 * Copies the database and runs SQLite's quick check on the copy before any file is replaced.
 * A failed check stops the update here, so a damaged database is never upgraded. The returned
 * note names the copy and stays on the job until the restarted server takes over.
 */
async function preUpdateCheck(state: UpdateInstallState): Promise<string> {
	setJob(state, "verifying", 70, "database backup");
	// awaits: sequential — the backup is taken before the integrity check
	const backup = await databaseBackupService.createBackup();
	const integrity = await databaseMaintenanceService.checkIntegrity();
	if (!integrity.ok) {
		throw new DomainError("validation", "The database failed its integrity check, so the update was not installed", {
			code: "update.database_integrity_failed",
			params: { backup: backup.fileName },
		});
	}

	return `database backup ${backup.fileName}, integrity check passed`;
}

async function fetchText(state: UpdateInstallState, url: string): Promise<string> {
	const fetcher = state.archiveFetcher ?? guardedFetch;
	const response = await fetcher(url, { signal: AbortSignal.timeout(60_000) });
	if (!response.ok)
		throw new DomainError("validation", `Checksum listing download failed with HTTP ${response.status}`, {
			code: "update.checksums_missing",
		});

	return await response.text();
}
