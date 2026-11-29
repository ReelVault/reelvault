/** Bounds for one admin sidecar run: work is batched and refused past the caps. */
export const REBUILD_MAX_TITLES = 200;
export const REBUILD_MAX_MEDIA_FILES = 10_000;
export const REBUILD_BATCH_SIZE = 25;
export const REBUILD_MAX_REPORTED_MISSING_PATHS = 20;

export interface SidecarRebuildRequest {
	/** Rebuild every title in one library, or an explicit set of titles. */
	readonly libraryId?: string | undefined;
	readonly metadataIds?: string[] | undefined;
	/** Keep existing sidecars byte-for-byte; otherwise replace them and keep one `.bak`. */
	readonly noOverwrite?: boolean | undefined;
}

export interface SidecarDryRunResult {
	readonly titleCount: number;
	readonly sidecarCount: number;
	readonly existingCount: number;
	readonly missingMediaPathCount: number;
	readonly missingMediaPaths: string[];
}

export interface SidecarRebuildResult {
	readonly titles: number;
	readonly written: number;
	readonly skipped: number;
	readonly failed: number;
	readonly missingMediaPathCount: number;
	readonly missingMediaPaths: string[];
}
