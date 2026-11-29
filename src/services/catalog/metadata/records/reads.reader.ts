import type {
	CollectionWithRelations,
	CursorPaginationQuery,
	DetailsViewSection,
	FacetQuery,
	FacetResults,
	FieldsQuery,
	MetadataDetailsViewQuery,
	MetadataDetailsViewResponse,
	MetadataFilters,
	MetadataPlaybackProgress,
	MetadataSorting,
	MetadataWithRelation,
	PaginatedResponse,
	PaginationQuery,
	SeasonWithEpisodes,
	SelectFields,
} from "@reelvault/sdk/common";
import { DEFAULT_NEXT_UP_RULES, type EpisodeOrdering, type NextUpRules, type SpecialsPolicy } from "@/config/playback-rules.config";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import type { SmartPlay } from "@/modules/streaming/streaming.types";
import { collectionRepository } from "@/repositories/collections.repository";
import { episodesRepository } from "@/repositories/episodes.repository";
import { mediaRepository } from "@/repositories/media-files.repository";
import { METADATA_FACET_NAMES, type MetadataFacetName } from "@/repositories/metadata/facets.reader";
import type { MetadataGroupBy } from "@/repositories/metadata/grouping.reader";
import type { MetadataPage } from "@/repositories/metadata/queries.reader";
import { type MetadataRootRow, metadataRepository } from "@/repositories/metadata.repository";
import type {
	MetadataRepositoryFilters,
	ProfileScopedBooleanFilter,
	ProfileScopedDateFilter,
	ProfileScopedStatusFilter,
} from "@/repositories/metadata-filters.utils";
import { searchGlobal as searchGlobalIndex } from "@/repositories/metadata-search.reader";
import { playbackRepository } from "@/repositories/playback.repository";
import { profilePreferencesRepository } from "@/repositories/profile-preferences.repository";
import { seasonsRepository } from "@/repositories/seasons.repository";
import { userRatingsRepository } from "@/repositories/user-ratings.repository";
import { watchedHistoryRepository } from "@/repositories/watched-history.repository";
import { watchlistRepository } from "@/repositories/watchlist.repository";
import { metadataActions, type ResourceActionContext, withActions } from "@/services/auth/resource-actions.service";
import { metadataLog } from "@/services/catalog/metadata/metadata.logger";
import { orderEpisodes, resolveEpisodeOrdering } from "@/services/playback/episode-order";
import { playbackProgressService } from "@/services/playback/playback-progress.service";
import { countSpecials, listedEpisodes, resolveSpecialsPolicy } from "@/services/playback/specials-policy";
import { assertMetadataExists } from "@/services/users/metadata-existence.utils";
import { groupBy } from "@/utils/array.utils";
import { assertFound, DomainError, errorMessage } from "@/utils/domain.errors";
import { clamp } from "@/utils/math.utils";
import { assertPaginationMode } from "@/utils/pagination.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { coerceBoolean } from "@/utils/type.utils";
import { defaultFacetCache, defaultFacetCacheKey } from "./facets.cache";

const PROFILE_SCOPED_FILTERS = ["watchedStatus", "userRating", "watchlist", "lastWatchedFrom", "lastWatchedTo"] as const;

/** Dropping a profile-scoped filter would silently return the whole catalog. */
function assertProfileForFilters(query: MetadataFilters | undefined, viewerProfileId: string | undefined): void {
	if (viewerProfileId) return;
	const field = PROFILE_SCOPED_FILTERS.find((name) => query?.[name] !== undefined);
	if (field) {
		throw new DomainError("validation", "A profile is required for this catalog filter", {
			code: "catalog.profile_required",
			params: { field },
		});
	}
}

/** Profile-scoped filters never take the profile from the query string — the
 * service pairs it with the value into a typed filter the repository consumes. */
function composeProfileScopedFilter(
	viewerProfileId: string | undefined,
	status: string | undefined,
): ProfileScopedStatusFilter | undefined {
	return viewerProfileId && status ? { profileId: viewerProfileId, status } : undefined;
}

function composeProfileScopedBoolean(
	viewerProfileId: string | undefined,
	flag: boolean | string | undefined,
): ProfileScopedBooleanFilter | undefined {
	return viewerProfileId && flag !== undefined ? { profileId: viewerProfileId, enabled: coerceBoolean(flag) } : undefined;
}

function composeProfileScopedDate(viewerProfileId: string | undefined, date: string | undefined): ProfileScopedDateFilter | undefined {
	return viewerProfileId && date ? { profileId: viewerProfileId, date } : undefined;
}

export async function getStatuses(): Promise<{ statuses: string[] }> {
	return { statuses: await metadataRepository.findDistinctStatuses() };
}

export async function searchGlobal(query: string, limit = 6) {
	return await runSafely(metadataLog, "searchGlobal", async () => {
		const term = query.trim();
		const safeLimit = clamp(limit, 1, 20);
		if (term.length < 2) return { titles: [], people: [], collections: [], genres: [] };

		return await searchGlobalIndex({ term, limit: safeLimit });
	});
}

type CatalogListQuery<F extends string> = CursorPaginationQuery &
	FieldsQuery<F> &
	MetadataFilters &
	MetadataSorting & {
		unwatchedFirst?: boolean | undefined;
		groupBy?: MetadataGroupBy | undefined;
		foldersFirst?: boolean | undefined;
	};

export async function getAll<F extends string>(
	query?: CatalogListQuery<F>,
	viewerProfileId?: string,
): Promise<MetadataPage<SelectFields<MetadataWithRelation, F>>> {
	return await runSafely(metadataLog, "getAll", async () => {
		assertPaginationMode(query ?? {});
		assertProfileForFilters(query, viewerProfileId);
		const {
			watchedStatus: _clientWatchedStatus,
			userRating: _clientUserRating,
			watchlist: _clientWatchlist,
			lastWatchedFrom: _clientLastWatchedFrom,
			lastWatchedTo: _clientLastWatchedTo,
			...clientFilters
		} = query ?? {};
		const watchedStatus = composeProfileScopedFilter(viewerProfileId, query?.watchedStatus);
		const userRating = composeProfileScopedFilter(viewerProfileId, query?.userRating);
		const inWatchlist = composeProfileScopedBoolean(viewerProfileId, query?.watchlist);
		const lastWatchedFrom = composeProfileScopedDate(viewerProfileId, query?.lastWatchedFrom);
		const lastWatchedTo = composeProfileScopedDate(viewerProfileId, query?.lastWatchedTo);

		return await metadataRepository.findPage({
			...clientFilters,
			hasMediaFiles: query?.hasMediaFiles ?? true,
			viewerProfileId,
			...(watchedStatus ? { watchedStatus } : {}),
			...(userRating ? { userRating } : {}),
			...(inWatchlist ? { watchlist: inWatchlist } : {}),
			...(lastWatchedFrom ? { lastWatchedFrom } : {}),
			...(lastWatchedTo ? { lastWatchedTo } : {}),
		});
	});
}

const DEFAULT_FACETS: readonly MetadataFacetName[] = ["genre", "decade", "library", "watched", "rating", "hasPoster"];
const MAX_FACETS = 10;

const FACET_NAME_STRINGS: readonly string[] = METADATA_FACET_NAMES;

function isFacetName(value: string): value is MetadataFacetName {
	return FACET_NAME_STRINGS.includes(value);
}

function normalizeFacets(value: FacetQuery["facets"]): MetadataFacetName[] {
	let supplied: string[] | undefined;
	if (Array.isArray(value)) {
		supplied = value;
	} else if (value) {
		supplied = value
			.split(",")
			.map((name) => name.trim())
			.filter((name) => name.length > 0);
	}
	const requested = supplied ?? [...DEFAULT_FACETS];
	if (requested.length > MAX_FACETS) {
		throw new DomainError("validation", "Too many facets requested", {
			code: "validation.too_many_facets",
			params: { max: MAX_FACETS },
		});
	}

	const names: MetadataFacetName[] = [];
	for (const name of requested) {
		if (!isFacetName(name)) {
			throw new DomainError("validation", "Unknown facet", { code: "validation.invalid_facet", params: { facet: name } });
		}
		names.push(name);
	}

	return names;
}

/** Counts for the requested facets, each over every list filter except its own. */
export async function getFacets(query?: MetadataFilters & FacetQuery, viewerProfileId?: string): Promise<FacetResults> {
	return await runSafely(metadataLog, "getFacets", async () => {
		assertProfileForFilters(query, viewerProfileId);
		const facets = normalizeFacets(query?.facets);
		const {
			watchedStatus: _clientWatchedStatus,
			userRating: _clientUserRating,
			watchlist: _clientWatchlist,
			lastWatchedFrom: _clientLastWatchedFrom,
			lastWatchedTo: _clientLastWatchedTo,
			facets: _clientFacets,
			...clientFilters
		} = query ?? {};
		const watchedStatus = composeProfileScopedFilter(viewerProfileId, query?.watchedStatus);
		const userRating = composeProfileScopedFilter(viewerProfileId, query?.userRating);
		const inWatchlist = composeProfileScopedBoolean(viewerProfileId, query?.watchlist);
		const lastWatchedFrom = composeProfileScopedDate(viewerProfileId, query?.lastWatchedFrom);
		const lastWatchedTo = composeProfileScopedDate(viewerProfileId, query?.lastWatchedTo);

		const filters: MetadataRepositoryFilters = {
			...clientFilters,
			hasMediaFiles: query?.hasMediaFiles ?? true,
			viewerProfileId,
			...(watchedStatus ? { watchedStatus } : {}),
			...(userRating ? { userRating } : {}),
			...(inWatchlist ? { watchlist: inWatchlist } : {}),
			...(lastWatchedFrom ? { lastWatchedFrom } : {}),
			...(lastWatchedTo ? { lastWatchedTo } : {}),
		};
		const isDefaultSet = facets.length === DEFAULT_FACETS.length && facets.every((name, index) => name === DEFAULT_FACETS[index]);
		if (!isDefaultSet) return await metadataRepository.findFacets(filters, facets, viewerProfileId);

		return await defaultFacetCache.getOrSet(defaultFacetCacheKey(filters, viewerProfileId), () =>
			metadataRepository.findFacets(filters, facets, viewerProfileId),
		);
	});
}

export { METADATA_FACET_NAMES };

export async function getById<F extends string>(
	metadataId: string,
	query?: FieldsQuery<F>,
): Promise<SelectFields<MetadataWithRelation, F>> {
	return await runSafely(metadataLog, "getById", async () => {
		const metadata = await metadataRepository.findByIdForRead(metadataId, query);

		assertFound(metadata, "Metadata", metadataId);

		return metadata;
	});
}

/**
 * Flat metadata row without any relation queries. Use for composite views
 * whose contract only carries the root row (playback view) — getById would
 * run the full detail-page relation load for nothing.
 */
export async function getRootsById(metadataId: string): Promise<MetadataRootRow | undefined> {
	return await runSafely(metadataLog, "getRootsById", async () => {
		return await metadataRepository.findRootsById(metadataId);
	});
}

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
		progress = playbackProgressService.computePlaybackProgress({
			metadata,
			mediaFiles: reads.mediaFiles,
			progressRows: reads.progressRows,
			episodes: reads.episodes,
		});
	}

	let smartPlay: SmartPlay | null = null;
	if (profileId && wantSmartPlay) {
		smartPlay = playbackProgressService.computeSmartPlay(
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
): Promise<RelatedSections> {
	const related: RelatedSections = {};
	if (wants("similar")) {
		const page = await metadataRepository.findSimilarPage(metadata.id, { limit: DETAILS_SIMILAR_LIMIT, fields }, metadata);
		related.similar = page.data;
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
		const related = await loadRelatedSections(metadata, query?.fields, wants);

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

export async function getSimilar<F extends string>(
	metadataId: string,
	query?: PaginationQuery & FieldsQuery<F>,
	source?: SelectFields<MetadataWithRelation, string>,
): Promise<PaginatedResponse<SelectFields<MetadataWithRelation, F>>> {
	return await runSafely(metadataLog, "getSimilar", async () => {
		await assertMetadataExists([metadataId]);

		return await metadataRepository.findSimilarPage(metadataId, query, source);
	});
}
