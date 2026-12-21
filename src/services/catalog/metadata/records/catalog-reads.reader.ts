import {
	type CursorPaginationQuery,
	type FacetQuery,
	type FacetResults,
	type FieldsQuery,
	isMetadataImageKind,
	METADATA_LIST_INCLUDES,
	type MetadataFilters,
	type MetadataImageKind,
	type MetadataImageTypesQuery,
	type MetadataSorting,
	type Page,
	type PaginationQuery,
} from "@reelvault/sdk/common";

import type {
	MetadataRepositoryFilters,
	ProfileScopedBooleanFilter,
	ProfileScopedDateFilter,
	ProfileScopedStatusFilter,
} from "@/repositories/catalog/metadata-filters.utils";
import type { LocalMetadataCard } from "@/repositories/catalog/metadata-relations/relations.types";
import { METADATA_FACET_NAMES, type MetadataFacetName } from "@/repositories/catalog/metadata/facets.reader";
import type { MetadataGroupBy } from "@/repositories/catalog/metadata/grouping.reader";
import type { MetadataPage } from "@/repositories/catalog/metadata/keyset-page.utils";
import { metadataRepository, type MetadataRootRow } from "@/repositories/catalog/metadata/metadata.repository";
import { metadataLog } from "@/services/catalog/metadata/metadata.logger";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { allowedMetadataIdsForProfile } from "@/services/users/ratings/profile-rating.service";
import { trimAndFilter, unique } from "@/utils/array/array.utils";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { assertPaginationMode } from "@/utils/http/pagination.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { coerceBoolean } from "@/utils/types/type.utils";

import { defaultFacetCache, defaultFacetCacheKey } from "./facets.cache";

const PROFILE_SCOPED_FILTERS = ["watchedStatus", "userRating", "inDefaultList", "lastWatchedFrom", "lastWatchedTo"] as const;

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

type RepositoryFilterViewKeys = "fields" | "cursor" | "sortBy" | "sortOrder" | "unwatchedFirst" | "groupBy" | "foldersFirst";

/** The single query-to-repository translation shared by list and facet reads. */
async function toRepositoryFilters<F extends string>(
	query: (CatalogListQuery<F> & FacetQuery) | undefined,
	viewerProfileId: string | undefined,
): Promise<MetadataRepositoryFilters & Pick<CatalogListQuery<F>, RepositoryFilterViewKeys>> {
	const {
		watchedStatus: _clientWatchedStatus,
		userRating: _clientUserRating,
		inDefaultList: _clientInDefaultList,
		lastWatchedFrom: _clientLastWatchedFrom,
		lastWatchedTo: _clientLastWatchedTo,
		facets: _clientFacets,
		...clientFilters
	} = query ?? {};
	const watchedStatus = composeProfileScopedFilter(viewerProfileId, query?.watchedStatus);
	const userRating = composeProfileScopedFilter(viewerProfileId, query?.userRating);
	const inDefaultList = composeProfileScopedBoolean(viewerProfileId, query?.inDefaultList);
	const lastWatchedFrom = composeProfileScopedDate(viewerProfileId, query?.lastWatchedFrom);
	const lastWatchedTo = composeProfileScopedDate(viewerProfileId, query?.lastWatchedTo);
	const contentRatingPolicy = await contentRatingPolicyForProfile(viewerProfileId);

	return {
		...clientFilters,
		// An explicit id list asks for those titles whether or not they have files yet.
		...(query?.hasMediaFiles === undefined && query?.metadataIds !== undefined ? {} : { hasMediaFiles: query?.hasMediaFiles ?? true }),
		viewerProfileId,
		...(contentRatingPolicy ? { contentRatingPolicy } : {}),
		...(watchedStatus ? { watchedStatus } : {}),
		...(userRating ? { userRating } : {}),
		...(inDefaultList ? { inDefaultList } : {}),
		...(lastWatchedFrom ? { lastWatchedFrom } : {}),
		...(lastWatchedTo ? { lastWatchedTo } : {}),
	};
}

type CatalogListQuery<F extends string> = CursorPaginationQuery &
	FieldsQuery<F> &
	MetadataImageTypesQuery &
	MetadataFilters &
	MetadataSorting & {
		unwatchedFirst?: boolean | undefined;
		groupBy?: MetadataGroupBy | undefined;
		foldersFirst?: boolean | undefined;
	};

/**
 * The batched list relations the route can ask for by `include` name; every
 * other include (`state`, `actions`) is assembled by the route itself.
 */
const LIST_INCLUDE_RELATIONS = METADATA_LIST_INCLUDES.filter((name) => name !== "state" && name !== "actions");

export async function getAll<F extends string>(
	query?: CatalogListQuery<F>,
	viewerProfileId?: string,
	/** The route's include set; absent keeps the default relations for internal callers. */
	included?: ReadonlySet<string>,
): Promise<MetadataPage<LocalMetadataCard<F>>> {
	return await runSafely(metadataLog, "getAll", async () => {
		assertPaginationMode(query ?? {});
		assertProfileForFilters(query, viewerProfileId);

		const imageTypes = parseImageTypes(query?.imageTypes);
		// The route prunes every relation but the included ones, so for that
		// caller they never load; internal callers keep the default set.
		const relations = included ? new Set(LIST_INCLUDE_RELATIONS.filter((name) => included.has(name))) : undefined;

		return await metadataRepository.findPage({ ...(await toRepositoryFilters(query, viewerProfileId)), imageTypes, relations });
	});
}

/** The `imageTypes` list, validated; an unknown kind is refused rather than silently ignored. */
export function parseImageTypes(value: string | undefined): MetadataImageKind[] | undefined {
	if (value === undefined) return undefined;

	const kinds: MetadataImageKind[] = [];
	for (const kind of unique(trimAndFilter(value.split(",")))) {
		if (!isMetadataImageKind(kind)) {
			throw new DomainError("validation", "Unknown image type", { code: "validation.invalid_image_type", params: { imageType: kind } });
		}

		kinds.push(kind);
	}

	return kinds;
}

const DEFAULT_FACETS: readonly MetadataFacetName[] = ["genre", "decade", "library", "watched", "rating", "hasPoster"];
const MAX_FACETS = 10;

const FACET_NAME_SET = new Set<string>(METADATA_FACET_NAMES);

function isFacetName(value: string): value is MetadataFacetName {
	return FACET_NAME_SET.has(value);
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
		const filters: MetadataRepositoryFilters = await toRepositoryFilters(query, viewerProfileId);

		return await defaultFacetCache.getOrSet(defaultFacetCacheKey(filters, viewerProfileId, facets), () =>
			metadataRepository.findFacets(filters, facets, viewerProfileId),
		);
	});
}

export async function getById<F extends string>(
	metadataId: string,
	query?: FieldsQuery<F>,
	viewerProfileId?: string,
	titleVerdicts?: Map<string, boolean>,
): Promise<LocalMetadataCard<F>> {
	return await runSafely(metadataLog, "getById", async () => {
		// A title above the profile ceiling is indistinguishable from a missing
		// one, and the `fields` query cannot be used to read it by id.
		if (!(await allowedMetadataIdsForProfile(viewerProfileId, [metadataId], undefined, titleVerdicts)).has(metadataId))
			assertFound(undefined, "Metadata", metadataId);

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

export async function getSimilar<F extends string>(
	metadataId: string,
	query?: PaginationQuery & FieldsQuery<F> & MetadataImageTypesQuery,
	viewerProfileId?: string,
	titleVerdicts?: Map<string, boolean>,
): Promise<Page<LocalMetadataCard<F>>> {
	return await runSafely(metadataLog, "getSimilar", async () => {
		const imageTypes = parseImageTypes(query?.imageTypes);
		// A title above the profile ceiling is indistinguishable from a missing
		// one here as in getById, and the page below counts only allowed titles.
		if (!(await allowedMetadataIdsForProfile(viewerProfileId, [metadataId], undefined, titleVerdicts)).has(metadataId))
			assertFound(undefined, "Metadata", metadataId);

		// The source read doubles as the 404 probe, so no separate existence query.
		const source = metadataRepository.findSimilarSource(metadataId);
		assertFound(source, "Metadata", metadataId);

		const contentRatingPolicy = await contentRatingPolicyForProfile(viewerProfileId);

		return await metadataRepository.findSimilarPage(metadataId, { ...query, imageTypes }, source, contentRatingPolicy);
	});
}
