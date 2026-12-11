export const USER_DATA_ADOPTION_FORMAT = "reelvault.user-data-adoption";
export const USER_DATA_ADOPTION_FORMAT_VERSION = 1;

/** Explicit admin-confirmed mapping. Nothing here is inferred from email, name or ids inside imported rows. */
export interface UserDataOwnerMapping {
	readonly sourceUserId: string;
	readonly targetUserId: string;
	readonly profiles: ReadonlyArray<{ sourceProfileId: string; targetProfileId: string }>;
}

export interface UserDataAdoptionManifest {
	readonly format: typeof USER_DATA_ADOPTION_FORMAT;
	readonly formatVersion: typeof USER_DATA_ADOPTION_FORMAT_VERSION;
	readonly sourceBackup: string;
	readonly owners: readonly UserDataOwnerMapping[];
	/** Optional prefix remap for media paths that moved between installs. */
	readonly pathRemap?: ReadonlyArray<{ from: string; to: string }>;
}

export type AdoptionStatus = "adopted" | "skipped" | "conflict" | "failed" | "needs-mapping" | "unsupported";

export interface AdoptionItem {
	readonly kind: "rating" | "watchlist" | "history" | "progress" | "stream-prefs" | "preference-blob";
	readonly sourceId: string;
	readonly status: AdoptionStatus;
	readonly code?: string;
	readonly detail?: string;
}

/** A validated row ready for the writer; ownership and target ids are already resolved. */
export interface PreparedAdoptionRow {
	readonly kind: AdoptionItem["kind"];
	readonly sourceId: string;
	readonly targetProfileId: string;
	readonly values: Record<string, unknown>;
	readonly note?: string;
}

export interface AdoptionPlan {
	readonly dryRun: boolean;
	readonly totals: Readonly<Record<AdoptionItem["kind"], number>>;
	readonly items: readonly AdoptionItem[];
}

export const ADOPTION_CODES = {
	ownerMissing: "user_adoption.owner_missing",
	profileMissing: "user_adoption.profile_missing",
	metadataMissing: "user_adoption.metadata_missing",
	metadataConflict: "user_adoption.metadata_conflict",
	mediaMissing: "user_adoption.media_missing",
	mediaConflict: "user_adoption.media_conflict",
	alreadyExists: "user_adoption.already_exists",
	sourceInvalid: "user_adoption.source_invalid",
	unsupported: "user_adoption.unsupported",
} as const;

export function emptyTotals(): Record<AdoptionItem["kind"], number> {
	return { rating: 0, watchlist: 0, history: 0, progress: 0, "stream-prefs": 0, "preference-blob": 0 };
}
