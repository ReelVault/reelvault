import type {
	CollectionWithRelations,
	DetailsViewSection,
	MetadataDetailsViewQuery,
	MetadataDetailsViewResponse,
	MetadataPlaybackProgress,
	MetadataWithRelation,
	PaginatedResponse,
	SeasonWithEpisodes,
} from "@reelvault/sdk/common";
import { DEFAULT_NEXT_UP_RULES, type EpisodeOrdering, type NextUpRules, type SpecialsPolicy } from "@/config/playback-rules.config";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import type { SmartPlay } from "@/modules/streaming/streaming.types";
import { collectionRepository } from "@/repositories/collections.repository";
import { episodesRepository } from "@/repositories/episodes.repository";
import { mediaRepository } from "@/repositories/media-files.repository";
import { metadataRepository } from "@/repositories/metadata.repository";
import { playbackRepository } from "@/repositories/playback.repository";
import { profilePreferencesRepository } from "@/repositories/profile-preferences.repository";
import { seasonsRepository } from "@/repositories/seasons.repository";
import { userRatingsRepository } from "@/repositories/user-ratings.repository";
import { watchedHistoryRepository } from "@/repositories/watched-history.repository";
import { watchlistRepository } from "@/repositories/watchlist.repository";
import { metadataActions, type ResourceActionContext, withActions } from "@/services/auth/resource-actions.service";
import { metadataLog } from "@/services/catalog/metadata/metadata.logger";
import { orderEpisodes, resolveEpisodeOrdering } from "@/services/playback/episode-order";
import { computePlaybackProgress, computeSmartPlay } from "@/services/playback/playback-progress.aggregator";
import { countSpecials, listedEpisodes, resolveSpecialsPolicy } from "@/services/playback/specials-policy";
import { isRatingAllowedForKids } from "@/services/users/kids-content.service";
import { type ProfilePolicy, resolveProfilePolicy } from "@/services/users/profile-policy.service";
import { groupBy } from "@/utils/array.utils";
import { assertFound, errorMessage } from "@/utils/domain.errors";
import { runSafely } from "@/utils/safe-execute.utils";

/**
 * A read that may degrade: a failure is logged with its context and replaced by `fallback`. Degraded reads must
 * be visible — a silent fallback would present the data as absent.
 */
function degradeOnError<T>(read: Promise<T>, message: string, context: Record<string, unknown>, fallback: T): Promise<T> {
	return read.catch((error: unknown) => {
		metadataLog.logger.warn(message, { ...context, error: errorMessage(error) });

		return fallback;
	});
}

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

/** All aggregate reads that back the details view, skipped when their section is not requested. */
async function loadDetailsReads(selection: DetailsReadSelection) {
	const { metadataId, profileId, isTv, wantUserState, wantSmartPlay, wantFiles, wantSeasons } = selection;

	let watchedState: Promise<boolean>;
	if (profileId && wantUserState) {
		watchedState = degradeOnError(
			watchedHistoryRepository.isWatched(profileId, metadataId),
			"Watched-state lookup failed — reporting as unwatched",
			{ metadataId, profileId },
			false,
		);
	} else {
		watchedState = Promise.resolve(false);
	}

	let progressRowsPromise: Promise<Awaited<ReturnType<typeof playbackRepository.findProgressRows>>>;
	if (profileId && (wantUserState || wantSmartPlay)) {
		progressRowsPromise = degradeOnError(
			playbackRepository.findProgressRows(metadataId, profileId),
			"Playback progress lookup failed — reporting as no progress",
			{ metadataId, profileId },
			[],
		);
	} else {
		progressRowsPromise = Promise.resolve([]);
	}

	let policies: Record<string, SpecialsPolicy> = {};
	let rules: NextUpRules = DEFAULT_NEXT_UP_RULES;
	let episodeOrders: Record<string, EpisodeOrdering> = {};
	if (profileId) {
		({ policies, rules, episodeOrders } = await profilePreferencesRepository.getSmartPlayPreferences({ profileId }));
	}

	const [seasons, episodes, mediaFiles, inWatchlist, ratingRecord, isWatchedRecord, progressRows] = await Promise.all([
		wantSeasons && isTv ? seasonsRepository.findByMetadataId(metadataId) : Promise.resolve([]),
		// The episodes are always read: `specialsCount` is a mandatory section.
		isTv ? episodesRepository.findByMetadataIdProjected(metadataId) : Promise.resolve([]),
		// Root rows only — the contract ships MediaFileSchema (no streams), so
		// the per-batch stream/library relation loads would be pure waste.
		wantFiles ? mediaRepository.findRootsByMetadataId(metadataId) : Promise.resolve([]),
		profileId && wantUserState ? watchlistRepository.isWatchlisted(profileId, metadataId) : Promise.resolve(false),
		profileId && wantUserState ? userRatingsRepository.findByProfileAndMetadata(profileId, metadataId) : Promise.resolve(null),
		watchedState,
		progressRowsPromise,
	]);

	return { seasons, episodes, mediaFiles, inWatchlist, ratingRecord, isWatchedRecord, progressRows, policies, rules, episodeOrders };
}

type DetailsReads = Awaited<ReturnType<typeof loadDetailsReads>>;

/** Grouping and playback derivation shared by the `seasons`, `userState` and `smartPlay` sections. */
function deriveDetailsProgress(
	metadata: MetadataWithRelation,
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
		episodes: orderEpisodes(episodesBySeason.get(season.id) ?? [], episodeOrder),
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

type SimilarRows = PaginatedResponse<MetadataWithRelation>["data"];
interface RelatedSections {
	similar?: SimilarRows;
	collection?: CollectionWithRelations | null;
}
type FullDetailsView = (MetadataDetailsViewResponse & { specialsCount: number }) & RelatedSections;

/** `similar` and `collection` are opt-in reads; neither runs for the default view. */
async function loadRelatedSections(
	metadata: MetadataWithRelation,
	fields: string | undefined,
	wants: (section: DetailsViewSection) => boolean,
	policy: ProfilePolicy,
): Promise<RelatedSections> {
	const related: RelatedSections = {};
	if (wants("similar")) {
		// Read full rows first: a `fields` list may omit contentRating, and the
		// ceiling must be applied before the response is projected.
		const page = await metadataRepository.findSimilarPage(metadata.id, { limit: DETAILS_SIMILAR_LIMIT }, metadata);
		let allowed = page.data;
		if (policy.ceiling !== "unrestricted" || !policy.includeUnrated) {
			allowed = page.data.filter((row) => isRatingAllowedForKids(row.contentRating, policy.ceiling, policy.includeUnrated));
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
	metadata: MetadataWithRelation;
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
		mediaFiles: reads.mediaFiles,
		seasons: derived.seasons,
		userState: {
			inWatchlist: reads.inWatchlist,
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
		assertFound(
			isRatingAllowedForKids(metadata.contentRating, policy.ceiling, policy.includeUnrated) ? metadata : null,
			"Metadata",
			metadataId,
		);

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
