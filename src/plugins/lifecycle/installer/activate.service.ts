import { rename } from "node:fs/promises";

/** Swaps the staged package into place. An upgrade moves the old package aside first and restores it if the swap fails. */
export async function activateStagedPackage(paths: {
	stagingDirectory: string;
	targetDirectory: string;
	backupDirectory: string | undefined;
	/** Test seam for the rename syscall, mirroring the swap seam in the update installer. */
	renamePackage?: ((oldPath: string, newPath: string) => Promise<void>) | undefined;
}): Promise<void> {
	const { stagingDirectory, targetDirectory, backupDirectory } = paths;
	const renamePackage = paths.renamePackage ?? rename;

	if (backupDirectory) {
		// Move the old installation aside; both renames are same-directory
		// so they are atomic on one filesystem. Restored on any failure below.
		await renamePackage(targetDirectory, backupDirectory);
	}

	try {
		await renamePackage(stagingDirectory, targetDirectory);
	} catch (error) {
		// A failed restore must not replace the swap failure that sent the activation here:
		// the old package stays in the backup directory for the startup reconciliation,
		// and the original error survives as the cause.
		const restoreFailures: unknown[] = [];
		if (backupDirectory) {
			try {
				await renamePackage(backupDirectory, targetDirectory);
			} catch (restoreError) {
				restoreFailures.push(restoreError);
			}
		}
		if (restoreFailures.length > 0) {
			throw new AggregateError(restoreFailures, "Restoring the previous plugin package after a failed activation also failed", {
				cause: error,
			});
		}

		throw error;
	}
}
