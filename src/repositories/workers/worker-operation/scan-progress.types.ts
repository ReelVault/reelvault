import type { ScanPhase } from "@/integrations/drizzle-orm/constants/scan-progress.constants";

/** Per-file progress of a library scan, stored on its worker operation. */
export interface ScanProgress {
	phase: ScanPhase;
	totalFiles: number;
	analyzedFiles: number;
	changedFiles: number;
	skippedFiles: number;
	failedFiles: number;
}

/** The stored shape: the phase is null for non-scan operations. */
export interface StoredScanProgress extends Omit<ScanProgress, "phase"> {
	scanPhase: ScanPhase | null;
}

export const EMPTY_SCAN_PROGRESS: ScanProgress = {
	phase: "queued",
	totalFiles: 0,
	analyzedFiles: 0,
	changedFiles: 0,
	skippedFiles: 0,
	failedFiles: 0,
};
