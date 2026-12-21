// awaits: sequential-file — the plan is fully resolved before the single write transaction starts
import { extractPathProviderIds, stripKnownProviderIdTags } from "@/modules/recognition/utils/recognition.utils";
import {
	countHistoryByMediaFiles,
	countProgressByMediaFiles,
	findCollectionsByMetadata,
	findEpisodesBySeasons,
	findLibrariesByIds,
	findMediaFilesByMetadata,
	findMetadataByIdentities,
	findMetadataByIds,
	findPlaylistItemsByMetadata,
	findProviderRatingsByMetadata,
	findSeasonsByMetadata,
	findUserRatingsByMetadata,
	type LibrarySummary,
	type MergeMediaFile,
	type MetadataSummary,
} from "@/repositories/catalog/metadata/metadata-merge-split.repository";
import { DomainError } from "@/utils/errors/domain.errors";

import {
	EMPTY_SPLIT_COUNTS,
	type MetadataSplitConflict,
	type MetadataSplitCounts,
	type MetadataSplitGroup,
	type MetadataSplitInput,
	type SplitData,
	type SplitPlan,
} from "./metadata-split.types";

const PATH_SEPARATOR_PATTERN = /[\\/]/;
const DOT_UNDERSCORE_PATTERN = /[._]/g;
const WHITESPACE_PATTERN = /\s+/g;

type GroupInfo = Pick<MetadataSplitGroup, "label" | "grouping" | "providerIds">;

function cleanFolderTitle(folder: string): string {
	return stripKnownProviderIdTags(folder).replaceAll(DOT_UNDERSCORE_PATTERN, " ").replaceAll(WHITESPACE_PATTERN, " ").trim();
}

function fileGroup(
	file: MergeMediaFile,
	mode: "library" | "folder",
	libraries: LibrarySummary[],
): Omit<MetadataSplitGroup, "title" | "fileIds" | "keepsOriginal"> {
	if (mode === "library") {
		const library = libraries.find((row) => row.id === file.libraryId);
		return { key: `library:${file.libraryId}`, label: library?.name ?? file.libraryId, grouping: "library", providerIds: {} };
	}

	const parts = file.filePath.split(PATH_SEPARATOR_PATTERN).filter(Boolean).slice(0, -1);
	const providerIds = extractPathProviderIds(parts);
	const providerKeys = Object.keys(providerIds).toSorted();
	if (providerKeys.length > 0) {
		const folder = parts.find((part) => providerKeys.some((key) => part.toLowerCase().includes(key))) ?? parts.at(-1) ?? "";
		const key = `provider:${Object.entries(providerIds)
			.toSorted(([left], [right]) => left.localeCompare(right))
			.map(([name, id]) => `${name}=${id}`)
			.join("|")}`;
		return { key, label: cleanFolderTitle(folder) || folder, grouping: "provider", providerIds };
	}

	const folder = parts.at(-1) ?? "";
	return { key: `folder:${folder}`, label: cleanFolderTitle(folder) || folder, grouping: "folder", providerIds: {} };
}

function baseTitle(group: GroupInfo, metadata: MetadataSummary, mode: "library" | "folder", keepsOriginal: boolean): string {
	if (keepsOriginal) return metadata.title;
	if (mode === "library") return `${metadata.title} (${group.label})`;

	return group.label;
}

function uniqueTitle(base: string, metadata: MetadataSummary, taken: Set<string>): { title: string; suffixed: boolean } {
	const keyOf = (title: string) => `${title}\u0000${metadata.type}\u0000${metadata.releaseDate}`;
	if (!taken.has(keyOf(base))) {
		taken.add(keyOf(base));
		return { title: base, suffixed: false };
	}

	let suffix = 2;
	let title = `${base} (${suffix})`;
	while (taken.has(keyOf(title))) {
		suffix++;
		title = `${base} (${suffix})`;
	}
	taken.add(keyOf(title));

	return { title, suffixed: true };
}

async function loadData(metadata: MetadataSummary, input: MetadataSplitInput): Promise<SplitData> {
	const allFiles = await findMediaFilesByMetadata([metadata.id]);
	const files = allFiles.filter((file) => {
		if (input.mode === "folder" && input.pathPrefix !== undefined) return file.filePath.startsWith(input.pathPrefix);
		return true;
	});
	const seasonRows = await findSeasonsByMetadata([metadata.id]);
	const seasons = seasonRows.map((season) => ({ id: season.id, seasonNumber: season.seasonNumber }));
	const episodes = await findEpisodesBySeasons(seasons.map((season) => season.id));
	const libraries = await findLibrariesByIds([...new Set(files.map((file) => file.libraryId))]);
	const [collections, providerRatings, playlistItems, userRatings, progress, history] = await Promise.all([
		findCollectionsByMetadata([metadata.id]),
		findProviderRatingsByMetadata([metadata.id]),
		findPlaylistItemsByMetadata([metadata.id]),
		findUserRatingsByMetadata([metadata.id]),
		countProgressByMediaFiles(files.map((file) => file.id)),
		countHistoryByMediaFiles(files.map((file) => file.id)),
	]);

	return { files, seasons, episodes, libraries, collections, providerRatings, playlistItems, userRatings, progress, history };
}

function buildGroups(params: {
	metadata: MetadataSummary;
	files: readonly MergeMediaFile[];
	mode: "library" | "folder";
	libraries: LibrarySummary[];
	conflicts: MetadataSplitConflict[];
	taken: Set<string>;
}): MetadataSplitGroup[] {
	const grouped = new Map<
		string,
		{ label: string; grouping: MetadataSplitGroup["grouping"]; fileIds: string[]; providerIds: Record<string, string> }
	>();
	for (const file of params.files) {
		const info = fileGroup(file, params.mode, params.libraries);
		const existing = grouped.get(info.key);
		if (existing) existing.fileIds.push(file.id);
		else grouped.set(info.key, { label: info.label, grouping: info.grouping, fileIds: [file.id], providerIds: info.providerIds });
	}

	const largest = Math.max(...[...grouped.values()].map((group) => group.fileIds.length));
	const primaryKey = [...grouped.entries()].find(([, group]) => group.fileIds.length === largest)?.[0];
	const groups: MetadataSplitGroup[] = [];
	for (const [key, group] of grouped) {
		const keepsOriginal = key === primaryKey;
		const title = baseTitle(group, params.metadata, params.mode, keepsOriginal);
		if (keepsOriginal) {
			groups.push({ key, ...group, title, keepsOriginal });
			continue;
		}
		const resolved = uniqueTitle(title, params.metadata, params.taken);
		if (resolved.suffixed) params.conflicts.push({ groupKey: key, kind: "title_suffixed", detail: resolved.title, resolution: "suffixed" });
		groups.push({ key, ...group, title: resolved.title, keepsOriginal });
	}

	return groups;
}

function seasonOwners(data: SplitData, groups: readonly MetadataSplitGroup[]): Map<string, Set<string>> {
	const owners = new Map<string, Set<string>>();
	for (const season of data.seasons) owners.set(season.id, new Set());
	const episodeById = new Map(data.episodes.map((episode) => [episode.id, episode]));
	const fileById = new Map<string, MergeMediaFile>();
	for (const file of data.files) {
		if (!fileById.has(file.id)) fileById.set(file.id, file);
	}
	for (const group of groups) {
		for (const fileId of group.fileIds) {
			const file = fileById.get(fileId);
			if (!file?.episodeId) continue;
			const seasonId = episodeById.get(file.episodeId)?.seasonId;
			if (seasonId) owners.get(seasonId)?.add(group.key);
		}
	}

	return owners;
}

function seasonsByGroup(groups: readonly MetadataSplitGroup[], data: SplitData, conflicts: MetadataSplitConflict[]): Map<string, string[]> {
	const owned = new Map<string, string[]>();
	const owners = seasonOwners(data, groups);
	for (const season of data.seasons) {
		const groupKeys = [...(owners.get(season.id) ?? [])];
		if (groupKeys.length > 1) {
			conflicts.push({
				groupKey: `season:${season.id}`,
				kind: "shared_season",
				detail: String(season.seasonNumber),
				resolution: "kept_on_original",
			});
			continue;
		}
		const key = groupKeys[0];
		if (!key) continue;
		if (groups.find((group) => group.key === key)?.keepsOriginal) continue;
		const list = owned.get(key);
		if (list) list.push(season.id);
		else owned.set(key, [season.id]);
	}

	return owned;
}

function countSplits(plan: SplitPlan): MetadataSplitCounts {
	const counts = { ...EMPTY_SPLIT_COUNTS };
	const movedFileIds: string[] = [];
	for (const group of plan.groups) {
		if (group.keepsOriginal) {
			counts.mediaFilesKept += group.fileIds.length;
			continue;
		}
		counts.mediaFilesMoved += group.fileIds.length;
		counts.providerIdsCreated += Object.keys(group.providerIds).length;
		movedFileIds.push(...group.fileIds);
	}
	const episodeCountBySeason = new Map<string, number>();
	for (const episode of plan.data.episodes) {
		episodeCountBySeason.set(episode.seasonId, (episodeCountBySeason.get(episode.seasonId) ?? 0) + 1);
	}
	for (const seasonIds of plan.seasonsByGroup.values()) {
		counts.seasonsMoved += seasonIds.length;
		for (const seasonId of seasonIds) counts.episodesMoved += episodeCountBySeason.get(seasonId) ?? 0;
	}
	for (const fileId of movedFileIds) {
		counts.progressMoved += plan.data.progress.get(fileId) ?? 0;
		counts.historyMoved += plan.data.history.get(fileId) ?? 0;
	}
	counts.groupsFound = plan.groups.length;
	counts.groupsCreated = plan.newTitles.size;
	counts.moviesCreated = plan.metadata.type === "movie" ? plan.newTitles.size : 0;
	counts.collectionsCopied = plan.data.collections.length * plan.newTitles.size;
	counts.providerRatingsCopied = plan.data.providerRatings.length * plan.newTitles.size;
	counts.playlistItemsCopied = plan.data.playlistItems.length * plan.newTitles.size;
	counts.userRatingsCopied = plan.data.userRatings.length * plan.newTitles.size;

	return counts;
}

function candidateTitles(
	metadata: MetadataSummary,
	data: SplitData,
	mode: "library" | "folder",
	libraries: LibrarySummary[],
): Array<{ title: string; type: string; releaseDate: string }> {
	const seen = new Set<string>();
	const identities: Array<{ title: string; type: string; releaseDate: string }> = [];
	for (const file of data.files) {
		const group = fileGroup(file, mode, libraries);
		const title = baseTitle(group, metadata, mode, false);
		if (seen.has(title)) continue;
		seen.add(title);
		identities.push({ title, type: metadata.type, releaseDate: metadata.releaseDate });
	}

	return identities;
}

export async function buildSplitPlan(input: MetadataSplitInput): Promise<SplitPlan> {
	const metadata = (await findMetadataByIds([input.metadataId]))[0];
	if (!metadata) {
		throw new DomainError("not_found", `Metadata not found: ${input.metadataId}`, {
			code: "metadata.split.foreign_metadata",
			params: { metadataId: input.metadataId },
		});
	}
	const data = await loadData(metadata, input);
	if (data.files.length === 0) {
		throw new DomainError("validation", "The title has no files to split", {
			code: "metadata.split.no_files",
			params: { metadataId: metadata.id },
		});
	}

	const conflicts: MetadataSplitConflict[] = [];
	const identities = await findMetadataByIdentities(candidateTitles(metadata, data, input.mode, data.libraries));
	const groups = buildGroups({ metadata, files: data.files, mode: input.mode, libraries: data.libraries, conflicts, taken: identities });
	if (groups.length < 2) {
		throw new DomainError("validation", "All files belong to one group", { code: "metadata.split.no_op" });
	}

	const newTitles = new Map<string, string>();
	const newMetadataIds = new Map<string, string>();
	for (const group of groups) {
		if (group.keepsOriginal) continue;
		newTitles.set(group.key, group.title);
		newMetadataIds.set(group.key, Bun.randomUUIDv7());
	}
	const plan: SplitPlan = {
		metadata,
		data,
		groups,
		counts: EMPTY_SPLIT_COUNTS,
		conflicts,
		newTitles,
		newMetadataIds,
		seasonsByGroup: seasonsByGroup(groups, data, conflicts),
	};
	plan.counts = countSplits(plan);

	return plan;
}

export function splitSummary(plan: SplitPlan): string {
	const counts = plan.counts;
	const parts = [
		`Split ${plan.metadata.title} into ${counts.groupsFound} groups`,
		`${counts.groupsCreated} new titles created`,
		`${counts.mediaFilesMoved} media files moved with ${counts.progressMoved} progress and ${counts.historyMoved} history rows`,
		`${counts.mediaFilesKept} files stay on the original`,
	];
	if (counts.seasonsMoved > 0) parts.push(`${counts.seasonsMoved} seasons and ${counts.episodesMoved} episodes moved`);
	if (counts.providerIdsCreated > 0) parts.push(`${counts.providerIdsCreated} provider ids linked from folder names`);

	return `${parts.join("; ")}.`;
}
