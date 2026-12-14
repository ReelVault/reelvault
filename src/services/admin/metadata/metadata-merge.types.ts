import type {
	CollectionRow,
	ExternalIdRow,
	MergeEpisode,
	MergeMediaFile,
	MergeMovie,
	MergeSeason,
	MetadataSummary,
	PlaylistMembershipRow,
	ProviderLinkRow,
	ProviderRatingRow,
	UserRatingRow,
} from "@/repositories/catalog/metadata/metadata-merge-split.repository";
import type { ContinueWatchingPinRow } from "@/repositories/users/profiles/continue-watching-pins.writer";

export const MERGE_MAX_SOURCES = 20;

export interface MetadataMergeInput {
	targetId: string;
	sourceIds: string[];
}

export interface MetadataMergeCounts {
	sourcesProcessed: number;
	sourcesDeleted: number;
	mediaFilesMoved: number;
	seasonsTransferred: number;
	episodesTransferred: number;
	episodesDeduplicated: number;
	externalIdsMoved: number;
	externalIdsSkipped: number;
	providerLinksMoved: number;
	providerLinksSkipped: number;
	collectionsMoved: number;
	collectionsSkipped: number;
	providerRatingsMoved: number;
	providerRatingsSkipped: number;
	playlistItemsMoved: number;
	playlistItemsSkipped: number;
	userRatingsMoved: number;
	userRatingsSkipped: number;
	progressMoved: number;
	historyMoved: number;
}

export type MergeConflictKind =
	| "episode_numbering"
	| "external_id"
	| "provider_link"
	| "collection"
	| "provider_rating"
	| "playlist_item"
	| "user_rating";

export interface MetadataMergeConflict {
	sourceId: string;
	kind: MergeConflictKind;
	detail: string;
	resolution: "reject" | "target_wins";
}

export interface MetadataMergePreview {
	dryRun: true;
	targetId: string;
	targetTitle: string;
	sourceIds: string[];
	summary: string;
	counts: MetadataMergeCounts;
	conflicts: MetadataMergeConflict[];
}

export interface MetadataMergeResult {
	applied: true;
	targetId: string;
	sourceIds: string[];
	summary: string;
	counts: MetadataMergeCounts;
	conflicts: MetadataMergeConflict[];
}

export interface TvSourcePlan {
	repoints: Array<{ targetEpisodeId: string; sourceEpisodeIds: string[] }>;
	movesByTargetSeason: Map<string, string[]>;
	transferSeasonIds: string[];
	deleteEpisodeIds: string[];
	deleteSeasonIds: string[];
}

export interface SourcePlan {
	sourceId: string;
	mediaFileIds: string[];
	movieId: string | null;
	tv: TvSourcePlan | null;
	externalIds: ExternalIdRow[];
	providerLinks: ProviderLinkRow[];
	collections: CollectionRow[];
	providerRatings: ProviderRatingRow[];
	playlistItems: PlaylistMembershipRow[];
	playlistItemDuplicates: string[];
	userRatings: UserRatingRow[];
	userRatingDuplicates: string[];
	continueWatchingPins: ContinueWatchingPinRow[];
	continueWatchingPinDuplicates: string[];
}

export interface MergePlan {
	targetId: string;
	targetTitle: string;
	sourceIds: string[];
	counts: MetadataMergeCounts;
	conflicts: MetadataMergeConflict[];
	sourcePlans: SourcePlan[];
}

export interface MergeData {
	metadata: MetadataSummary[];
	mediaFiles: MergeMediaFile[];
	seasons: MergeSeason[];
	episodes: MergeEpisode[];
	movies: MergeMovie[];
	externalIds: ExternalIdRow[];
	providerLinks: ProviderLinkRow[];
	collections: CollectionRow[];
	providerRatings: ProviderRatingRow[];
	playlistItems: PlaylistMembershipRow[];
	userRatings: UserRatingRow[];
	continueWatchingPins: ContinueWatchingPinRow[];
	progress: Map<string, number>;
	history: Map<string, number>;
}

export interface WorkingState {
	seasons: Map<string, MergeSeason[]>;
	episodesBySeason: Map<string, MergeEpisode[]>;
	episodeById: Map<string, MergeEpisode>;
	episodeIndex: Map<MergeEpisode, number>;
	targetEpisodeSlots: Map<string, MergeEpisode>;
	mediaFilesByMetadata: Map<string, MergeMediaFile[]>;
	movieByMetadata: Map<string, MergeMovie>;
	externalIdsByMetadata: Map<string, ExternalIdRow[]>;
	providerLinksByMetadata: Map<string, ProviderLinkRow[]>;
	collectionsByMetadata: Map<string, CollectionRow[]>;
	providerRatingsByMetadata: Map<string, ProviderRatingRow[]>;
	playlistItemsByMetadata: Map<string, PlaylistMembershipRow[]>;
	userRatingsByMetadata: Map<string, UserRatingRow[]>;
	continueWatchingPinsByMetadata: Map<string, ContinueWatchingPinRow[]>;
	takenExternalIds: Set<string>;
	takenProviders: Set<string>;
	takenCollections: Set<string>;
	takenRatings: Set<string>;
	takenPlaylistItems: Set<string>;
	takenUserRatings: Set<string>;
	takenContinueWatchingPins: Set<string>;
}

export interface PlanContext {
	data: MergeData;
	working: WorkingState;
	conflicts: MetadataMergeConflict[];
	counts: MetadataMergeCounts;
}

export interface PartitionInput<T> {
	rows: readonly T[];
	keyOf: (row: T) => string;
	taken: Set<string>;
	kind: MergeConflictKind;
	sourceId: string;
	conflicts: MetadataMergeConflict[];
	counts: MetadataMergeCounts;
	movedField: keyof MetadataMergeCounts;
	skippedField: keyof MetadataMergeCounts;
}

export const EMPTY_MERGE_COUNTS: MetadataMergeCounts = {
	sourcesProcessed: 0,
	sourcesDeleted: 0,
	mediaFilesMoved: 0,
	seasonsTransferred: 0,
	episodesTransferred: 0,
	episodesDeduplicated: 0,
	externalIdsMoved: 0,
	externalIdsSkipped: 0,
	providerLinksMoved: 0,
	providerLinksSkipped: 0,
	collectionsMoved: 0,
	collectionsSkipped: 0,
	providerRatingsMoved: 0,
	providerRatingsSkipped: 0,
	playlistItemsMoved: 0,
	playlistItemsSkipped: 0,
	userRatingsMoved: 0,
	userRatingsSkipped: 0,
	progressMoved: 0,
	historyMoved: 0,
};
