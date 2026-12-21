import type { CatalogFilterOptionGroup, CatalogFilterOptions } from "@reelvault/sdk/common";

import { readCatalogFilterValues, readProfileCatalogRatings } from "@/repositories/catalog/catalog-filter-options.reader";
import { allowsAllContent, resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { DomainError } from "@/utils/errors/domain.errors";

import { catalogFilterOptionsCache } from "./catalog-filter-options.cache";

const CATALOG_FILTER_OPTION_GROUPS = {
	genres: true,
	libraries: true,
	years: true,
	decades: true,
	resolutions: true,
	hdr: true,
	videoCodecs: true,
	audioCodecs: true,
	audioLanguages: true,
	subtitleLanguages: true,
	statuses: true,
	ratings: true,
	updatedAt: true,
} satisfies Record<keyof CatalogFilterOptions, true>;

function isCatalogFilterOptionGroup(value: string): value is CatalogFilterOptionGroup {
	return Object.hasOwn(CATALOG_FILTER_OPTION_GROUPS, value);
}

/** Requested blocks, each validated; a single name, repeated names and a comma-separated list all count. */
function normalizeGroups(groups: string | readonly string[] | undefined): CatalogFilterOptionGroup[] | undefined {
	if (groups === undefined) return undefined;

	const values: readonly string[] = typeof groups === "string" ? [groups] : groups;
	const names: CatalogFilterOptionGroup[] = [];
	for (const value of values) {
		for (const part of value.split(",")) {
			const name = part.trim();
			if (name.length === 0) continue;
			if (!isCatalogFilterOptionGroup(name)) {
				throw new DomainError("validation", "Unknown filter option group", {
					code: "validation.invalid_filter_group",
					params: { group: name },
				});
			}
			if (!names.includes(name)) names.push(name);
		}
	}

	return names.length > 0 ? names : undefined;
}

function pickGroups(options: CatalogFilterOptions, groups: readonly CatalogFilterOptionGroup[]): Partial<CatalogFilterOptions> {
	const wanted = new Set(groups);
	const selected: Partial<CatalogFilterOptions> = {};
	if (wanted.has("genres")) selected.genres = options.genres;
	if (wanted.has("libraries")) selected.libraries = options.libraries;
	if (wanted.has("years")) selected.years = options.years;
	if (wanted.has("decades")) selected.decades = options.decades;
	if (wanted.has("resolutions")) selected.resolutions = options.resolutions;
	if (wanted.has("hdr")) selected.hdr = options.hdr;
	if (wanted.has("videoCodecs")) selected.videoCodecs = options.videoCodecs;
	if (wanted.has("audioCodecs")) selected.audioCodecs = options.audioCodecs;
	if (wanted.has("audioLanguages")) selected.audioLanguages = options.audioLanguages;
	if (wanted.has("subtitleLanguages")) selected.subtitleLanguages = options.subtitleLanguages;
	if (wanted.has("statuses")) selected.statuses = options.statuses;
	if (wanted.has("ratings")) selected.ratings = options.ratings;
	if (wanted.has("updatedAt")) selected.updatedAt = options.updatedAt;
	return selected;
}

/**
 * Server-driven filter values for the catalog, served from the global cache with the time they were computed.
 * Only the ratings block honors the active profile's content-rating ceiling; every other block stays global.
 */
export async function getCatalogFilterOptions(
	groups?: string | readonly string[],
	profileId?: string,
): Promise<Partial<CatalogFilterOptions>> {
	const requested = normalizeGroups(groups);
	const options = await catalogFilterOptionsCache.getCatalogFilterOptions(readCatalogFilterValues);
	const selected = requested === undefined ? options : pickGroups(options, requested);
	if (selected.ratings === undefined || profileId === undefined) return selected;

	const policy = await resolveProfilePolicy(profileId);
	if (allowsAllContent(policy)) return selected;

	return {
		...selected,
		ratings: await readProfileCatalogRatings({ allowedRatings: [...(policy.allowedRatings ?? [])], includeUnrated: policy.includeUnrated }),
	};
}
