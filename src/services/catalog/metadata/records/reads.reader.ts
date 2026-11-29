import type {
	CursorPaginationQuery,
	FacetQuery,
	FacetResults,
	FieldsQuery,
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
import type { SmartPlay } from "@/modules/streaming/streaming.types";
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

export async function getDetailsView(
	metadataId: string,
	profileId?: string,
	actionContext?: ResourceActionContext,
): Promise<MetadataDetailsViewResponse & { specialsCount: number }> {
	return await runSafely(metadataLog, "getDetailsView", async () => {
		const metadata = await metadataRepository.findByIdForRead(metadataId);
		assertFound(metadata, "Metadata", metadataId);

		const isTv = metadata.type === "tv_show";

		let watchedState: Promise<boolean>;
		if (profileId) {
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
		if (profileId) {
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
			[policies, rules, episodeOrders] = await Promise.all([
				profilePreferencesRepository.getSeriesSpecialsPolicies({ profileId }),
				profilePreferencesRepository.getNextUpRules({ profileId }),
				profilePreferencesRepository.getSeriesEpisodeOrders({ profileId }),
			]);
		}
		const specialsPolicy = resolveSpecialsPolicy(policies, metadataId);
		const episodeOrder = resolveEpisodeOrdering(episodeOrders, metadataId, metadata.numberingMode);
		const [seasonsResult, episodesResult, mediaFilesResult, inWatchlist, ratingRecord, isWatchedRecord, progressRows] = await Promise.all([
			isTv ? seasonsRepository.findByMetadataId(metadataId) : Promise.resolve([]),
			isTv ? episodesRepository.findByMetadataIdProjected(metadataId) : Promise.resolve([]),
			// Root rows only — the contract ships MediaFileSchema (no streams), so
			// the per-batch stream/library relation loads would be pure waste.
			mediaRepository.findRootsByMetadataId(metadataId),
			profileId ? watchlistRepository.isWatchlisted(profileId, metadataId) : Promise.resolve(false),
			profileId ? userRatingsRepository.findByProfileAndMetadata(profileId, metadataId) : Promise.resolve(null),
			watchedState,
			progressRowsPromise,
		]);

		const mediaFilesByEpisodeId = groupBy(mediaFilesResult, (m) => m.episodeId);
		const enrichedEpisodes = listedEpisodes(episodesResult, specialsPolicy).map((ep) => ({
			...ep,
			mediaFiles: mediaFilesByEpisodeId.get(ep.id) ?? [],
		}));

		// `episodesResult` is empty for non-TV metadata, so no extra guard here.
		const episodesBySeason = groupBy(enrichedEpisodes, (ep) => ep.seasonId);
		const seasonsWithEpisodes: SeasonWithEpisodes[] = seasonsResult.map((season) => ({
			...season,
			episodes: orderEpisodes(episodesBySeason.get(season.id) ?? [], episodeOrder),
		}));

		let progress: MetadataPlaybackProgress | null = null;
		if (profileId) {
			progress = playbackProgressService.computePlaybackProgress({
				metadata,
				mediaFiles: mediaFilesResult,
				progressRows,
				episodes: episodesResult,
			});
		}

		let smartPlay: SmartPlay | null = null;
		if (profileId) {
			smartPlay = playbackProgressService.computeSmartPlay(
				{
					metadata,
					mediaFiles: mediaFilesResult,
					progressRows,
					seasons: seasonsResult,
					episodes: episodesResult,
				},
				{ metadataId, specialsPolicy, nextUpRules: rules, episodeOrder },
			);
		}

		return withActions(
			{
				metadata,
				mediaFiles: mediaFilesResult,
				seasons: seasonsWithEpisodes,
				userState: {
					inWatchlist,
					rating: ratingRecord?.rating ?? null,
					isWatched: isWatchedRecord,
					progress,
				},
				smartPlay: smartPlay?.suggestion ?? null,
				specialsCount: countSpecials(episodesResult),
			},
			actionContext && metadataActions({ ...actionContext, mediaFiles: mediaFilesResult }),
		);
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
