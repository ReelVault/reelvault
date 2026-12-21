// awaits: sequential-file — each read narrows the rows the next read needs before the plan is built
import {
	type CollectionRow,
	countHistoryByMediaFiles,
	countProgressByMediaFiles,
	type ExternalIdRow,
	findCollectionsByMetadata,
	findEpisodesBySeasons,
	findExternalIdsByMetadata,
	findMediaFilesByMetadata,
	findMetadataByIds,
	findMoviesByMetadata,
	findPlaylistItemsByMetadata,
	findProviderLinksByMetadata,
	findProviderRatingsByMetadata,
	findSeasonsByMetadata,
	findUserRatingsByMetadata,
	type MergeEpisode,
	type MergeMovie,
	type MetadataSummary,
	type PlaylistMembershipRow,
	type ProviderLinkRow,
	type ProviderRatingRow,
	type UserRatingRow,
} from "@/repositories/catalog/metadata/metadata-merge-split.repository";
import { planTvShowMerge } from "@/repositories/catalog/metadata/metadata-merge.repository";
import {
	type ContinueWatchingPinRow,
	findContinueWatchingPinsByMetadata,
} from "@/repositories/users/profiles/continue-watching-pins.writer";
import { DomainError } from "@/utils/errors/domain.errors";

import {
	EMPTY_MERGE_COUNTS,
	MERGE_MAX_SOURCES,
	type MergeData,
	type MergePlan,
	type MetadataMergeInput,
	type PartitionInput,
	type PlanContext,
	type SourcePlan,
	type TvSourcePlan,
	type WorkingState,
} from "./metadata-merge.types";

function assertValidInput(input: MetadataMergeInput): void {
	if (input.sourceIds.length === 0) {
		throw new DomainError("validation", "Merge needs at least one source", { code: "metadata.merge.no_sources" });
	}
	if (input.sourceIds.length > MERGE_MAX_SOURCES) {
		throw new DomainError("validation", `Merge accepts at most ${MERGE_MAX_SOURCES} sources`, {
			code: "metadata.merge.too_many_sources",
			params: { limit: MERGE_MAX_SOURCES },
		});
	}
	if (input.sourceIds.includes(input.targetId)) {
		throw new DomainError("validation", "Target cannot be its own source", {
			code: "metadata.merge.same_id",
			params: { metadataId: input.targetId },
		});
	}
	if (new Set(input.sourceIds).size !== input.sourceIds.length) {
		throw new DomainError("validation", "The same source was listed twice", { code: "metadata.merge.duplicate_source" });
	}
}

async function loadData(ids: readonly string[]): Promise<MergeData> {
	const metadata = await findMetadataByIds(ids);
	const mediaFiles = await findMediaFilesByMetadata(ids);
	const seasons = await findSeasonsByMetadata(ids);
	const episodes = await findEpisodesBySeasons(seasons.map((season) => season.id));
	const movies = await findMoviesByMetadata(ids);
	const externalIds = await findExternalIdsByMetadata(ids);
	const providerLinks = await findProviderLinksByMetadata(ids);
	const collections = await findCollectionsByMetadata(ids);
	const providerRatings = await findProviderRatingsByMetadata(ids);
	const playlistItems = await findPlaylistItemsByMetadata(ids);
	const userRatings = await findUserRatingsByMetadata(ids);
	const continueWatchingPins = await findContinueWatchingPinsByMetadata(ids);
	const progress = await countProgressByMediaFiles(mediaFiles.map((file) => file.id));
	const history = await countHistoryByMediaFiles(mediaFiles.map((file) => file.id));

	return {
		metadata,
		mediaFiles,
		seasons,
		episodes,
		movies,
		externalIds,
		providerLinks,
		collections,
		providerRatings,
		playlistItems,
		userRatings,
		continueWatchingPins,
		progress,
		history,
	};
}

function assertTargetsAreValid(
	target: MetadataSummary | undefined,
	sourceIds: string[],
	metadata: MetadataSummary[],
): asserts target is MetadataSummary {
	if (!target) {
		throw new DomainError("not_found", "Target metadata not found", { code: "metadata.merge.foreign_target" });
	}
	for (const sourceId of sourceIds) {
		const source = metadata.find((item) => item.id === sourceId);
		if (!source) {
			throw new DomainError("not_found", `Source metadata not found: ${sourceId}`, {
				code: "metadata.merge.foreign_source",
				params: { metadataId: sourceId },
			});
		}
		if (source.type !== target.type) {
			throw new DomainError("validation", "Cannot merge titles of different types", {
				code: "metadata.merge.type_mismatch",
				params: { metadataId: sourceId, type: target.type },
			});
		}
	}
}

function episodeIdentity(episode: { episodeType: string; episodeNumber: number }): string {
	return `${episode.episodeType}:${episode.episodeNumber}`;
}

function episodesConflict(source: MergeEpisode, target: MergeEpisode): boolean {
	if (source.title !== null && target.title !== null && source.title !== target.title) return true;
	if (source.airDate !== null && target.airDate !== null && source.airDate !== target.airDate) return true;

	return false;
}

function assertNoEpisodeConflicts(sourceId: string, sourceSeasons: MergeData["seasons"], working: WorkingState): void {
	const sourceSeasonsById = new Map(sourceSeasons.map((season) => [season.id, season.seasonNumber]));
	const candidates: MergeEpisode[] = [];
	for (const season of sourceSeasons) {
		for (const episode of working.episodesBySeason.get(season.id) ?? []) candidates.push(episode);
	}
	candidates.sort((a, b) => (working.episodeIndex.get(a) ?? 0) - (working.episodeIndex.get(b) ?? 0));
	for (const episode of candidates) {
		const seasonNumber = sourceSeasonsById.get(episode.seasonId);
		if (seasonNumber === undefined) continue;
		const match = working.targetEpisodeSlots.get(`${seasonNumber}:${episodeIdentity(episode)}`);
		if (match && episodesConflict(episode, match)) {
			throw new DomainError("conflict", "Two titles hold different episodes at the same number", {
				code: "metadata.merge.episode_conflict",
				params: { sourceId, seasonNumber: String(seasonNumber), episodeNumber: String(episode.episodeNumber) },
			});
		}
	}
}

function addTransferredEpisodeSlots(working: WorkingState, movedSeasons: MergeData["seasons"]): void {
	const batch: Array<{ seasonNumber: number; episode: MergeEpisode }> = [];
	for (const season of movedSeasons) {
		for (const episode of working.episodesBySeason.get(season.id) ?? []) {
			if (episode.seasonId !== season.id) continue;
			batch.push({ seasonNumber: season.seasonNumber, episode });
		}
	}
	batch.sort((a, b) => (working.episodeIndex.get(a.episode) ?? 0) - (working.episodeIndex.get(b.episode) ?? 0));
	for (const { seasonNumber, episode } of batch) {
		working.targetEpisodeSlots.set(`${seasonNumber}:${episodeIdentity(episode)}`, episode);
	}
}

function groupByMetadataId<T extends { metadataId: string }>(rows: readonly T[]): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const row of rows) {
		const list = groups.get(row.metadataId);
		if (list) list.push(row);
		else groups.set(row.metadataId, [row]);
	}

	return groups;
}

function groupEpisodes(seasonIds: Iterable<string>, episodesBySeason: Map<string, MergeEpisode[]>): Map<string, MergeEpisode[]> {
	const groups = new Map<string, MergeEpisode[]>();
	for (const seasonId of seasonIds) groups.set(seasonId, [...(episodesBySeason.get(seasonId) ?? [])]);

	return groups;
}

function planTvShows(target: MetadataSummary, sourceId: string, ctx: PlanContext): TvSourcePlan | null {
	if (target.type !== "tv_show") return null;

	const { working } = ctx;
	const sourceSeasons = working.seasons.get(sourceId) ?? [];
	const targetSeasons = working.seasons.get(target.id) ?? [];
	const targetSeasonIds = new Set(targetSeasons.map((season) => season.id));
	assertNoEpisodeConflicts(sourceId, sourceSeasons, working);

	const plan = planTvShowMerge(
		sourceSeasons,
		targetSeasons,
		groupEpisodes(
			sourceSeasons.map((season) => season.id),
			working.episodesBySeason,
		),
		groupEpisodes(targetSeasonIds, working.episodesBySeason),
	);
	updateWorkingState(sourceId, target.id, plan, working);
	ctx.counts.episodesDeduplicated += plan.deleteEpisodeIds.length;
	for (const episodeIds of plan.movesByTargetSeason.values()) ctx.counts.episodesTransferred += episodeIds.length;
	ctx.counts.seasonsTransferred += plan.transferSeasonIds.length;
	for (const seasonId of plan.transferSeasonIds) ctx.counts.episodesTransferred += (working.episodesBySeason.get(seasonId) ?? []).length;

	return {
		repoints: [...plan.mediaFileRepoints].map(([targetEpisodeId, sourceEpisodeIds]) => ({ targetEpisodeId, sourceEpisodeIds })),
		movesByTargetSeason: plan.movesByTargetSeason,
		transferSeasonIds: plan.transferSeasonIds,
		deleteEpisodeIds: plan.deleteEpisodeIds,
		deleteSeasonIds: plan.deleteSeasonIds,
	};
}

function updateWorkingState(sourceId: string, targetId: string, plan: ReturnType<typeof planTvShowMerge>, working: WorkingState): void {
	const movedSeasons = (working.seasons.get(sourceId) ?? []).filter((season) => plan.transferSeasonIds.includes(season.id));
	working.seasons.set(targetId, [...(working.seasons.get(targetId) ?? []), ...movedSeasons]);
	working.seasons.set(
		sourceId,
		(working.seasons.get(sourceId) ?? []).filter((season) => !plan.deleteSeasonIds.includes(season.id)),
	);
	for (const [targetSeasonId, episodeIds] of plan.movesByTargetSeason) {
		const list = working.episodesBySeason.get(targetSeasonId) ?? [];
		for (const episodeId of episodeIds) {
			const episode = working.episodeById.get(episodeId);
			if (episode) list.push(episode);
		}
		working.episodesBySeason.set(targetSeasonId, list);
	}
	addTransferredEpisodeSlots(working, movedSeasons);
}

function partition<T>(input: PartitionInput<T>): { move: T[]; duplicates: string[] } {
	const move: T[] = [];
	const duplicates: string[] = [];
	for (const row of input.rows) {
		const key = input.keyOf(row);
		if (input.taken.has(key)) {
			duplicates.push(key);
			input.conflicts.push({ sourceId: input.sourceId, kind: input.kind, detail: key, resolution: "target_wins" });
			input.counts[input.skippedField]++;
		} else {
			move.push(row);
			input.taken.add(key);
			input.counts[input.movedField]++;
		}
	}

	return { move, duplicates };
}

interface Transfers {
	externalIds: { move: ExternalIdRow[]; duplicates: string[] };
	providerLinks: { move: ProviderLinkRow[]; duplicates: string[] };
	collections: { move: CollectionRow[]; duplicates: string[] };
	providerRatings: { move: ProviderRatingRow[]; duplicates: string[] };
	playlistItems: { move: PlaylistMembershipRow[]; duplicates: string[] };
	userRatings: { move: UserRatingRow[]; duplicates: string[] };
}

function planContinueWatchingPins(sourceId: string, ctx: PlanContext): { move: ContinueWatchingPinRow[]; duplicates: string[] } {
	const move: ContinueWatchingPinRow[] = [];
	const duplicates: string[] = [];
	for (const row of ctx.working.continueWatchingPinsByMetadata.get(sourceId) ?? []) {
		if (ctx.working.takenContinueWatchingPins.has(row.profileId)) duplicates.push(row.profileId);
		else {
			move.push(row);
			ctx.working.takenContinueWatchingPins.add(row.profileId);
		}
	}

	return { move, duplicates };
}

function planTransfers(sourceId: string, ctx: PlanContext): Transfers {
	const { working } = ctx;
	const base = { sourceId, conflicts: ctx.conflicts, counts: ctx.counts };

	return {
		externalIds: partition({
			...base,
			rows: working.externalIdsByMetadata.get(sourceId) ?? [],
			keyOf: (row) => row.identifierType,
			taken: working.takenExternalIds,
			kind: "external_id",
			movedField: "externalIdsMoved",
			skippedField: "externalIdsSkipped",
		}),
		providerLinks: partition({
			...base,
			rows: working.providerLinksByMetadata.get(sourceId) ?? [],
			keyOf: (row) => row.providerId,
			taken: working.takenProviders,
			kind: "provider_link",
			movedField: "providerLinksMoved",
			skippedField: "providerLinksSkipped",
		}),
		collections: partition({
			...base,
			rows: working.collectionsByMetadata.get(sourceId) ?? [],
			keyOf: (row) => row.collectionId,
			taken: working.takenCollections,
			kind: "collection",
			movedField: "collectionsMoved",
			skippedField: "collectionsSkipped",
		}),
		providerRatings: partition({
			...base,
			rows: working.providerRatingsByMetadata.get(sourceId) ?? [],
			keyOf: (row) => row.source,
			taken: working.takenRatings,
			kind: "provider_rating",
			movedField: "providerRatingsMoved",
			skippedField: "providerRatingsSkipped",
		}),
		playlistItems: partition({
			...base,
			rows: working.playlistItemsByMetadata.get(sourceId) ?? [],
			keyOf: (row) => row.playlistId,
			taken: working.takenPlaylistItems,
			kind: "playlist_item",
			movedField: "playlistItemsMoved",
			skippedField: "playlistItemsSkipped",
		}),
		userRatings: partition({
			...base,
			rows: working.userRatingsByMetadata.get(sourceId) ?? [],
			keyOf: (row) => row.profileId,
			taken: working.takenUserRatings,
			kind: "user_rating",
			movedField: "userRatingsMoved",
			skippedField: "userRatingsSkipped",
		}),
	};
}

function buildSourcePlan(target: MetadataSummary, sourceId: string, ctx: PlanContext): SourcePlan {
	const tv = planTvShows(target, sourceId, ctx);
	const transfers = planTransfers(sourceId, ctx);
	const pins = planContinueWatchingPins(sourceId, ctx);

	return {
		sourceId,
		mediaFileIds: (ctx.working.mediaFilesByMetadata.get(sourceId) ?? []).map((file) => file.id),
		movieId: ctx.working.movieByMetadata.get(sourceId)?.id ?? null,
		tv,
		externalIds: transfers.externalIds.move,
		providerLinks: transfers.providerLinks.move,
		collections: transfers.collections.move,
		providerRatings: transfers.providerRatings.move,
		playlistItems: transfers.playlistItems.move,
		playlistItemDuplicates: transfers.playlistItems.duplicates,
		userRatings: transfers.userRatings.move,
		userRatingDuplicates: transfers.userRatings.duplicates,
		continueWatchingPins: pins.move,
		continueWatchingPinDuplicates: pins.duplicates,
	};
}

function createWorkingState(data: MergeData, target: MetadataSummary): WorkingState {
	const seasons = groupByMetadataId(data.seasons);
	const episodesBySeason = new Map<string, MergeEpisode[]>();
	const episodeById = new Map<string, MergeEpisode>();
	const episodeIndex = new Map<MergeEpisode, number>();
	let episodePosition = 0;
	for (const episode of data.episodes) {
		episodeIndex.set(episode, episodePosition);
		episodePosition += 1;
		const list = episodesBySeason.get(episode.seasonId);
		if (list) list.push(episode);
		else episodesBySeason.set(episode.seasonId, [episode]);
		if (!episodeById.has(episode.id)) episodeById.set(episode.id, episode);
	}
	const externalIdsByMetadata = groupByMetadataId(data.externalIds);
	const providerLinksByMetadata = groupByMetadataId(data.providerLinks);
	const collectionsByMetadata = groupByMetadataId(data.collections);
	const providerRatingsByMetadata = groupByMetadataId(data.providerRatings);
	const playlistItemsByMetadata = groupByMetadataId(data.playlistItems);
	const userRatingsByMetadata = groupByMetadataId(data.userRatings);
	const continueWatchingPinsByMetadata = groupByMetadataId(data.continueWatchingPins);
	const movieByMetadata = new Map<string, MergeMovie>();
	for (const movie of data.movies) {
		if (!movieByMetadata.has(movie.metadataId)) movieByMetadata.set(movie.metadataId, movie);
	}
	const targetSeasonNumberById = new Map((seasons.get(target.id) ?? []).map((season) => [season.id, season.seasonNumber]));
	const targetEpisodeSlots = new Map<string, MergeEpisode>();
	for (const episode of data.episodes) {
		const seasonNumber = targetSeasonNumberById.get(episode.seasonId);
		if (seasonNumber === undefined) continue;
		targetEpisodeSlots.set(`${seasonNumber}:${episodeIdentity(episode)}`, episode);
	}

	return {
		seasons,
		episodesBySeason,
		episodeById,
		episodeIndex,
		targetEpisodeSlots,
		mediaFilesByMetadata: groupByMetadataId(data.mediaFiles),
		movieByMetadata,
		externalIdsByMetadata,
		providerLinksByMetadata,
		collectionsByMetadata,
		providerRatingsByMetadata,
		playlistItemsByMetadata,
		userRatingsByMetadata,
		continueWatchingPinsByMetadata,
		takenExternalIds: new Set((externalIdsByMetadata.get(target.id) ?? []).map((row) => row.identifierType)),
		takenProviders: new Set((providerLinksByMetadata.get(target.id) ?? []).map((row) => row.providerId)),
		takenCollections: new Set((collectionsByMetadata.get(target.id) ?? []).map((row) => row.collectionId)),
		takenRatings: new Set((providerRatingsByMetadata.get(target.id) ?? []).map((row) => row.source)),
		takenPlaylistItems: new Set((playlistItemsByMetadata.get(target.id) ?? []).map((row) => row.playlistId)),
		takenUserRatings: new Set((userRatingsByMetadata.get(target.id) ?? []).map((row) => row.profileId)),
		takenContinueWatchingPins: new Set((continueWatchingPinsByMetadata.get(target.id) ?? []).map((row) => row.profileId)),
	};
}

function countAttachedRows(mediaFileIds: readonly string[], attached: Map<string, number>): number {
	let total = 0;
	for (const id of mediaFileIds) total += attached.get(id) ?? 0;

	return total;
}

function hasNoChanges(counts: MergePlan["counts"]): boolean {
	return (
		counts.mediaFilesMoved === 0 &&
		counts.episodesTransferred === 0 &&
		counts.episodesDeduplicated === 0 &&
		counts.seasonsTransferred === 0 &&
		counts.externalIdsMoved === 0 &&
		counts.providerLinksMoved === 0 &&
		counts.collectionsMoved === 0 &&
		counts.providerRatingsMoved === 0 &&
		counts.playlistItemsMoved === 0 &&
		counts.userRatingsMoved === 0
	);
}

export async function buildMergePlan(input: MetadataMergeInput): Promise<MergePlan> {
	assertValidInput(input);
	const data = await loadData([input.targetId, ...input.sourceIds]);
	const target = data.metadata.find((item) => item.id === input.targetId);
	assertTargetsAreValid(target, input.sourceIds, data.metadata);
	const ctx: PlanContext = { data, working: createWorkingState(data, target), conflicts: [], counts: { ...EMPTY_MERGE_COUNTS } };
	const sourcePlans: SourcePlan[] = [];
	for (const sourceId of input.sourceIds) sourcePlans.push(buildSourcePlan(target, sourceId, ctx));

	const sourceIdSet = new Set(input.sourceIds);
	const sourceFileIds = data.mediaFiles.filter((file) => sourceIdSet.has(file.metadataId)).map((file) => file.id);
	ctx.counts.sourcesProcessed = input.sourceIds.length;
	ctx.counts.sourcesDeleted = input.sourceIds.length;
	ctx.counts.mediaFilesMoved = sourceFileIds.length;
	ctx.counts.progressMoved = countAttachedRows(sourceFileIds, data.progress);
	ctx.counts.historyMoved = countAttachedRows(sourceFileIds, data.history);
	const movedPins = sourcePlans.reduce((total, source) => total + source.continueWatchingPins.length, 0);
	if (hasNoChanges(ctx.counts) && movedPins === 0) {
		throw new DomainError("validation", "The sources hold no data to merge", { code: "metadata.merge.no_op" });
	}

	return {
		targetId: target.id,
		targetTitle: target.title,
		sourceIds: input.sourceIds,
		counts: ctx.counts,
		conflicts: ctx.conflicts,
		sourcePlans,
	};
}

export function mergeSummary(plan: MergePlan): string {
	const counts = plan.counts;
	const parts = [
		`Merge ${plan.sourceIds.length} title${plan.sourceIds.length === 1 ? "" : "s"} into ${plan.targetTitle}`,
		`${counts.mediaFilesMoved} media files follow their new owner`,
		`${counts.progressMoved} progress and ${counts.historyMoved} history rows move with those files`,
	];
	if (counts.episodesTransferred > 0 || counts.episodesDeduplicated > 0) {
		parts.push(`${counts.episodesTransferred} episodes transferred and ${counts.episodesDeduplicated} duplicates removed`);
	}
	if (counts.externalIdsSkipped + counts.collectionsSkipped + counts.providerRatingsSkipped > 0) {
		parts.push("collisions keep the target's values");
	}
	const movedPins = plan.sourcePlans.reduce((total, source) => total + source.continueWatchingPins.length, 0);
	const collidedPins = plan.sourcePlans.reduce((total, source) => total + source.continueWatchingPinDuplicates.length, 0);
	if (movedPins > 0) parts.push(`${movedPins} continue watching pin${movedPins === 1 ? " follows" : "s follow"} their title`);
	if (collidedPins > 0)
		parts.push(`${collidedPins} pin collision${collidedPins === 1 ? "" : "s"} keep${collidedPins === 1 ? "s" : ""} the target's pin`);
	parts.push(`${counts.sourcesDeleted} sources deleted`);

	return `${parts.join("; ")}.`;
}
