import type { CollectionWithRelations, MetadataPlaybackProgress, Page } from "@reelvault/sdk/common";
import type { DetailsViewSection, MetadataDetailsViewQuery, MetadataDetailsViewResponse, SeasonWithEpisodes } from "@reelvault/sdk/compat";
import { DEFAULT_NEXT_UP_RULES, type EpisodeOrdering, type NextUpRules, type SpecialsPolicy } from "@/config/playback-rules.config";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import type { SmartPlay } from "@/modules/streaming/streaming.types";
import { collectionRepository } from "@/repositories/catalog/collections/collections.repository";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import type { LocalMetadataCard } from "@/repositories/catalog/metadata-relations/relations.types";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import { playlistItemsRepository } from "@/repositories/playlists/playlist-items.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { userRatingsRepository } from "@/repositories/users/user-ratings.repository";
import { metadataActions, type ResourceActionContext, withActions } from "@/services/auth/permissions/resource-actions.service";
import { metadataLog } from "@/services/catalog/metadata/metadata.logger";
import { computePlaybackProgress, computeSmartPlay } from "@/services/playback/progress/playback-progress.aggregator";
import { orderEpisodes, resolveEpisodeOrdering } from "@/services/playback/queue/episode-order.resolver";
import { countSpecials, listedEpisodes, resolveSpecialsPolicy } from "@/services/playback/smart-play/specials.policy";
import { allowsAllContent, type ResolvedProfilePolicy, resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { isRatingAllowed } from "@/services/users/ratings/content-rating.service";
import { groupBy } from "@/utils/array/array.utils";
import { assertFound } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

/** Bounded related-title read for the opt-in `similar` section. */
const DETAILS_SIMILAR_LIMIT = 12;

interface DetailsReadSelection {
	metadataId: string;
	profileId: string | undefined;
	isTv: boolean;
	wantUserState: boolean;
	wantSmartPlay: boolean;
	wantFiles: boolean;
	wantSeasons: boolean;
}

/** Whether the title sits on the profile's system default list. */
async function isInDefaultList(profileId: string, metadataId: string): Promise<boolean> {
	const ids = await playlistItemsRepository.findDefaultListIds(profileId, [metadataId]);

	return ids.has(metadataId);
}

/** All aggregate reads that back the details view, skipped when their section is not requested. */
async function loadDetailsReads(selection: DetailsReadSelection) {
	const { metadataId, profileId, isTv, wantUserState, wantSmartPlay, wantFiles } = selection;

	let policies: Record<string, SpecialsPolicy> = {};
	let rules: NextUpRules = DEFAULT_NEXT_UP_RULES;
	let episodeOrders: Record<string, EpisodeOrdering> = {};
	if (profileId) {
		({ policies, rules, episodeOrders } = await profilePreferencesRepository.getSmartPlayPreferences({ profileId }));
	}

	// One bundle statement carries the seasons, episodes, root media files, progress
	// rows and watched flag. It runs only when a section (or the always-present
	// `specialsCount` of a series) needs one of them; the per-section gates below
	// then reproduce exactly which parts the historical separate reads returned.
	const needsBundle = wantFiles || wantUserState || wantSmartPlay || isTv;
	const bundlePromise = needsBundle ? playbackRepository.findMetadataDetailsData(metadataId, profileId) : Promise.resolve(null);

	let inDefaultListPromise: Promise<boolean> = Promise.resolve(false);
	if (profileId && wantUserState) {
		inDefaultListPromise = isInDefaultList(profileId, metadataId);
	}

	const [bundle, inDefaultList, ratingRecord] = await Promise.all([
		bundlePromise,
		inDefaultListPromise,
		profileId && wantUserState ? userRatingsRepository.findByProfileAndMetadata(profileId, metadataId) : Promise.resolve(null),
	]);

	const gated = gateBundleReads(bundle, selection);

	return { ...gated, inDefaultList, ratingRecord, policies, rules, episodeOrders };
}

type DetailsBundle = Awaited<ReturnType<typeof playbackRepository.findMetadataDetailsData>>;

/** The bundle parts each section gate admits, exactly as the historical separate reads returned them. */
function gateBundleReads(bundle: DetailsBundle | null, selection: DetailsReadSelection) {
	const { profileId, isTv, wantUserState, wantSmartPlay, wantFiles, wantSeasons } = selection;

	return {
		seasons: isTv && wantSeasons ? (bundle?.seasons ?? []) : [],
		// The episodes feed `specialsCount`, a mandatory section, so a series always reads them.
		episodes: isTv ? (bundle?.episodes ?? []) : [],
		mediaFiles: wantFiles ? (bundle?.mediaFiles ?? []) : [],
		progressRows: profileId && (wantUserState || wantSmartPlay) ? (bundle?.progressRows ?? []) : [],
		isWatchedRecord: profileId && wantUserState ? (bundle?.isWatched ?? false) : false,
	};
}

type DetailsReads = Awaited<ReturnType<typeof loadDetailsReads>>;

/** Grouping and playback derivation shared by the `seasons`, `userState` and `smartPlay` sections. */
function deriveDetailsProgress(
	metadata: LocalMetadataCard,
	reads: DetailsReads,
	profileId: string | undefined,
	wantUserState: boolean,
	wantSmartPlay: boolean,
) {
	const specialsPolicy = resolveSpecialsPolicy(reads.policies, metadata.id);
	const episodeOrder = resolveEpisodeOrdering(reads.episodeOrders, metadata.id, metadata.numberingMode);
	const mediaFilesByEpisodeId = groupBy(reads.mediaFiles, (file) => file.episodeId);
	const enrichedEpisodes = listedEpisodes(reads.episodes, specialsPolicy).map((episode) => ({
		...episode,
		mediaFiles: mediaFilesByEpisodeId.get(episode.id) ?? [],
	}));

	// `episodes` is empty for non-TV metadata, so no extra guard here.
	const episodesBySeason = groupBy(enrichedEpisodes, (episode) => episode.seasonId);
	const seasons: SeasonWithEpisodes[] = reads.seasons.map((season) => ({
		...season,
		createdAt: season.createdAt.toISOString(),
		updatedAt: season.updatedAt.toISOString(),
		episodes: orderEpisodes(episodesBySeason.get(season.id) ?? [], episodeOrder).map((episode) => ({
			...episode,
			createdAt: episode.createdAt.toISOString(),
			updatedAt: episode.updatedAt.toISOString(),
			mediaFiles: episode.mediaFiles.map((file) => ({
				...file,
				createdAt: file.createdAt.toISOString(),
				updatedAt: file.updatedAt.toISOString(),
			})),
		})),
	}));

	let progress: MetadataPlaybackProgress | null = null;
	if (profileId && wantUserState) {
		progress = computePlaybackProgress({
			metadata,
			mediaFiles: reads.mediaFiles,
			progressRows: reads.progressRows,
			episodes: reads.episodes,
		});
	}

	let smartPlay: SmartPlay | null = null;
	if (profileId && wantSmartPlay) {
		smartPlay = computeSmartPlay(
			{
				metadata,
				mediaFiles: reads.mediaFiles,
				progressRows: reads.progressRows,
				seasons: reads.seasons,
				episodes: reads.episodes,
			},
			{ metadataId: metadata.id, specialsPolicy, nextUpRules: reads.rules, episodeOrder },
		);
	}

	return { seasons, progress, smartPlay };
}

type SimilarRows = Page<LocalMetadataCard>["data"];
interface RelatedSections {
	similar?: SimilarRows;
	collection?: CollectionWithRelations | null;
}
type FullDetailsView = (MetadataDetailsViewResponse & { specialsCount: number }) & RelatedSections;

/** `similar` and `collection` are opt-in reads; neither runs for the default view. */
async function loadRelatedSections(
	metadata: LocalMetadataCard,
	fields: string | undefined,
	wants: (section: DetailsViewSection) => boolean,
	policy: ResolvedProfilePolicy,
): Promise<RelatedSections> {
	const related: RelatedSections = {};
	if (wants("similar")) {
		// Read full rows first: a `fields` list may omit contentRating, and the
		// ceiling must be applied before the response is projected.
		const page = await metadataRepository.findSimilarPage(metadata.id, { limit: DETAILS_SIMILAR_LIMIT }, metadata);
		let allowed = page.data;
		if (!allowsAllContent(policy)) {
			allowed = page.data.filter((row) => isRatingAllowed(row.contentRating, policy));
		}
		const projection = parseFields({ fields });
		related.similar = allowed.map((row) => applyFields(row, projection));
	}
	if (wants("collection") && metadata.collections[0]) {
		related.collection = (await collectionRepository.findByIdForRead(metadata.collections[0].id)) ?? null;
	}

	return related;
}

interface AssembleDetailsInput {
	metadata: LocalMetadataCard;
	reads: DetailsReads;
	derived: ReturnType<typeof deriveDetailsProgress>;
	related: RelatedSections;
	actionContext: ResourceActionContext | undefined;
	fields: ReturnType<typeof parseFields>;
	wants: (section: DetailsViewSection) => boolean;
	wantUserState: boolean;
	wantSmartPlay: boolean;
	wantFiles: boolean;
}

/** Assembles the response in the historical key order so the default body stays byte-identical. */
function assembleDetailsView(input: AssembleDetailsInput): FullDetailsView {
	const { metadata, reads, derived, related, actionContext, fields, wants, wantFiles } = input;

	const view: FullDetailsView = {
		metadata: applyFields(metadata, fields),
		mediaFiles: reads.mediaFiles.map((file) => ({
			...file,
			createdAt: file.createdAt.toISOString(),
			updatedAt: file.updatedAt.toISOString(),
		})),
		seasons: derived.seasons,
		userState: {
			inDefaultList: reads.inDefaultList,
			rating: reads.ratingRecord?.rating ?? null,
			isWatched: reads.isWatchedRecord,
			progress: derived.progress,
		},
		smartPlay: derived.smartPlay?.suggestion ?? null,
		specialsCount: countSpecials(reads.episodes),
	};
	if (related.similar) view.similar = related.similar;
	if (wants("collection")) view.collection = related.collection ?? null;
	for (const section of ["mediaFiles", "seasons", "userState", "smartPlay"] as const) {
		if (!wants(section)) Reflect.deleteProperty(view, section);
	}

	return withActions(view, actionContext && metadataActions({ ...actionContext, mediaFiles: wantFiles ? reads.mediaFiles : [] }));
}

export async function getDetailsView(
	metadataId: string,
	profileId?: string,
	actionContext?: ResourceActionContext,
	query?: MetadataDetailsViewQuery,
): Promise<MetadataDetailsViewResponse & { specialsCount: number }> {
	return await runSafely(metadataLog, "getDetailsView", async () => {
		const metadata = await metadataRepository.findByIdForRead(metadataId);
		assertFound(metadata, "Metadata", metadataId);
		const policy = await resolveProfilePolicy(profileId);
		// An excluded title is indistinguishable from a missing one: `fields`
		// cannot name it into existence and a wider page limit cannot reach it.
		assertFound(isRatingAllowed(metadata.contentRating, policy) ? metadata : null, "Metadata", metadataId);

		// Without `include`, only the four historical sections are served: `similar`
		// and `collection` are opt-in reads and never run on the default path.
		const included = new Set<DetailsViewSection>(query?.include ?? ["mediaFiles", "seasons", "smartPlay", "userState"]);
		const wants = (section: DetailsViewSection): boolean => included.has(section);
		const wantUserState = wants("userState");
		const wantSmartPlay = wants("smartPlay");
		// Seasons carry episode media files, so a season read also needs the file rows.
		// Actions are computed from the files even when the section is omitted:
		// `play`/`download` must not report "no files" for a playable title.
		const wantFiles = actionContext !== undefined || wants("mediaFiles") || wants("seasons") || wantUserState || wantSmartPlay;
		const wantSeasons = wants("seasons") || wantSmartPlay;
		const fields = parseFields({ fields: query?.fields });

		const reads = await loadDetailsReads({
			metadataId,
			profileId,
			isTv: metadata.type === "tv_show",
			wantUserState,
			wantSmartPlay,
			wantFiles,
			wantSeasons,
		});
		const derived = deriveDetailsProgress(metadata, reads, profileId, wantUserState, wantSmartPlay);
		const related = await loadRelatedSections(metadata, query?.fields, wants, policy);

		return assembleDetailsView({
			metadata,
			reads,
			derived,
			related,
			actionContext,
			fields,
			wants,
			wantUserState,
			wantSmartPlay,
			wantFiles,
		});
	});
}
