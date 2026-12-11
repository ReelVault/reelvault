export type ChecklistStatus = "ok" | "blocked";

export interface ChecklistItem<TCode extends string, TDetails> {
	code: TCode;
	status: ChecklistStatus;
	details: TDetails;
}

export interface PreMajorChecklist {
	ready: boolean;
	/** Stable blocking-reason codes, in a fixed order. */
	blockingReasons: string[];
	items: {
		backup: ChecklistItem<"backup", { lastVerifiedAt: string | null; ageHours: number | null; maxAgeHours: number; validBackups: number }>;
		activeStreams: ChecklistItem<"active_streams", { count: number }>;
		pendingMigrations: ChecklistItem<"pending_migrations", { count: number }>;
		watchedHistory: ChecklistItem<"watched_history", { count: number }>;
		counts: ChecklistItem<"counts", { libraries: number; mediaFiles: number; titles: number }>;
		diskSpace: ChecklistItem<"disk_space", { usedGb: number; totalGb: number; percent: number } | null>;
	};
}

export interface ChecklistCounts {
	libraries: number;
	mediaFiles: number;
	titles: number;
	watchedHistory: number;
}

export interface BackupStatusRow {
	createdAt: string;
	manifestStatus: "valid" | "legacy" | "invalid";
}

export interface ChecklistDependencies {
	listBackups(): Promise<BackupStatusRow[]>;
	countActiveStreams(): number;
	countPendingMigrations(): Promise<number>;
	countCatalogRows(): Promise<ChecklistCounts>;
	diskSnapshot(): { usedGb: number; totalGb: number; percent: number } | undefined;
	now(): Date;
}
