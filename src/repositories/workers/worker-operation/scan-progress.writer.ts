import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import type { ScanProgress } from "./scan-progress.types";
import { updateOperation } from "./shared.utils";

/** Replaces the scan phase and counters in one statement; callers batch their updates per chunk. */
export async function writeScanProgress(operationId: string, progress: ScanProgress, tx?: DatabaseTransaction): Promise<void> {
	await updateOperation(
		operationId,
		{
			scanPhase: progress.phase,
			totalFiles: progress.totalFiles,
			analyzedFiles: progress.analyzedFiles,
			changedFiles: progress.changedFiles,
			skippedFiles: progress.skippedFiles,
			failedFiles: progress.failedFiles,
			updatedAt: new Date(),
		},
		tx,
	);
}
