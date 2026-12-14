import type {
	CollectionRow,
	LibrarySummary,
	MergeEpisode,
	MergeMediaFile,
	MetadataSummary,
	PlaylistMembershipRow,
	ProviderRatingRow,
	UserRatingRow,
} from "@/repositories/catalog/metadata/metadata-merge-split.repository";

export interface MetadataSplitInput {
	metadataId: string;
	mode: "library" | "folder";
	/** Folder mode: only files under this path prefix take part in the split. */
	pathPrefix?: string | undefined;
}

export interface MetadataSplitCounts {
	groupsFound: number;
	groupsCreated: number;
	mediaFilesMoved: number;
	mediaFilesKept: number;
	seasonsMoved: number;
	episodesMoved: number;
	moviesCreated: number;
	collectionsCopied: number;
	providerRatingsCopied: number;
	playlistItemsCopied: number;
	userRatingsCopied: number;
	progressMoved: number;
	historyMoved: number;
	providerIdsCreated: number;
}

export interface MetadataSplitGroup {
	key: string;
	label: string;
	grouping: "library" | "provider" | "folder";
	title: string;
	fileIds: string[];
	providerIds: Record<string, string>;
	keepsOriginal: boolean;
}

export interface MetadataSplitConflict {
	groupKey: string;
	kind: "shared_season" | "title_suffixed";
	detail: string;
	resolution: "kept_on_original" | "suffixed";
}

export interface MetadataSplitPreview {
	dryRun: true;
	metadataId: string;
	mode: "library" | "folder";
	summary: string;
	counts: MetadataSplitCounts;
	groups: MetadataSplitGroup[];
	conflicts: MetadataSplitConflict[];
}

export interface MetadataSplitResult {
	applied: true;
	metadataId: string;
	mode: "library" | "folder";
	summary: string;
	counts: MetadataSplitCounts;
	groups: MetadataSplitGroup[];
	newMetadataIds: string[];
	conflicts: MetadataSplitConflict[];
}

export interface SplitSeason {
	id: string;
	seasonNumber: number;
}

export interface SplitData {
	files: MergeMediaFile[];
	seasons: SplitSeason[];
	episodes: MergeEpisode[];
	libraries: LibrarySummary[];
	collections: CollectionRow[];
	providerRatings: ProviderRatingRow[];
	playlistItems: PlaylistMembershipRow[];
	userRatings: UserRatingRow[];
	progress: Map<string, number>;
	history: Map<string, number>;
}

export interface SplitPlan {
	metadata: MetadataSummary;
	data: SplitData;
	groups: MetadataSplitGroup[];
	counts: MetadataSplitCounts;
	conflicts: MetadataSplitConflict[];
	newTitles: Map<string, string>;
	newMetadataIds: Map<string, string>;
	seasonsByGroup: Map<string, string[]>;
}

export const EMPTY_SPLIT_COUNTS: MetadataSplitCounts = {
	groupsFound: 0,
	groupsCreated: 0,
	mediaFilesMoved: 0,
	mediaFilesKept: 0,
	seasonsMoved: 0,
	episodesMoved: 0,
	moviesCreated: 0,
	collectionsCopied: 0,
	providerRatingsCopied: 0,
	playlistItemsCopied: 0,
	userRatingsCopied: 0,
	progressMoved: 0,
	historyMoved: 0,
	providerIdsCreated: 0,
};
