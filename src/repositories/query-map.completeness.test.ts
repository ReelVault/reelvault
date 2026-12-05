import { expect, test } from "bun:test";
import {
	AdminAuditQuerySchema,
	AdminDownloadJobsQuerySchema,
	AdminUsersQuerySchema,
	AdminWorkerJobsQuerySchema,
	CollectionFiltersSchema,
	CollectionSortingSchema,
	CompanyFiltersSchema,
	CompanySortingSchema,
	GenreFiltersSchema,
	GenreSortingSchema,
	KeywordFiltersSchema,
	KeywordSortingSchema,
	MediaFileFiltersSchema,
	MediaFileSortingSchema,
	MetadataFiltersSchema,
	MetadataSortingSchema,
	WatchedHistoryFiltersSchema,
	WatchedHistorySortingSchema,
	WatchlistFiltersSchema,
	WatchlistSortingSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { checkQueryMapCompleteness } from "../../tests/helpers/filter-map.helper";
import { adminAuditQueryMap } from "./admin-audit.repository";
import { collectionQueryMap } from "./collections.repository";
import { companyQueryMap } from "./companies.repository";
import { downloadJobQueryMap } from "./downloads.repository";
import { genreQueryMap } from "./genres.repository";
import { keywordQueryMap } from "./keywords.repository";
import { mediaFileQueryMap } from "./media-files/shared.utils";
import { metadataQueryMap } from "./metadata-filters.utils";
import { adminUsersQueryMap } from "./users.repository";
import { watchedHistoryQueryMap } from "./watched-history/listing.reader";
import { watchlistQueryMap } from "./watchlist.repository";
import { workerJobQueryMap } from "./worker-jobs/intake.repository";

const CONTROLS = ["page", "limit", "fields", "sortBy", "sortOrder"] as const;
const AUDIT_CONTROLS = ["fields", "sortBy", "sortOrder"] as const;

/**
 * A declared filter with no SQL handler is silently ignored at runtime. Every
 * repository's map is checked here, so adding a contract key fails the suite
 * until its handler arrives. Behavioral filter cases stay with their owners.
 */
const maps = [
	{
		name: "watchlist",
		check: () =>
			checkQueryMapCompleteness({
				filters: WatchlistFiltersSchema,
				sorting: WatchlistSortingSchema,
				queryMap: watchlistQueryMap,
				internalFilters: ["contentRatingPolicy"],
			}),
	},
	{
		name: "watched history",
		check: () =>
			checkQueryMapCompleteness({
				filters: WatchedHistoryFiltersSchema,
				sorting: WatchedHistorySortingSchema,
				queryMap: watchedHistoryQueryMap,
				internalFilters: ["contentRatingPolicy"],
			}),
	},
	{
		name: "genre",
		check: () => checkQueryMapCompleteness({ filters: GenreFiltersSchema, sorting: GenreSortingSchema, queryMap: genreQueryMap }),
	},
	{
		name: "keyword",
		check: () => checkQueryMapCompleteness({ filters: KeywordFiltersSchema, sorting: KeywordSortingSchema, queryMap: keywordQueryMap }),
	},
	{
		name: "company",
		check: () => checkQueryMapCompleteness({ filters: CompanyFiltersSchema, sorting: CompanySortingSchema, queryMap: companyQueryMap }),
	},
	{
		name: "collection",
		check: () =>
			checkQueryMapCompleteness({ filters: CollectionFiltersSchema, sorting: CollectionSortingSchema, queryMap: collectionQueryMap }),
	},
	{
		name: "media file",
		check: () =>
			checkQueryMapCompleteness({
				filters: MediaFileFiltersSchema,
				sorting: MediaFileSortingSchema,
				queryMap: mediaFileQueryMap,
				internalFilters: ["contentRatingPolicy"],
			}),
	},
	{
		name: "metadata",
		check: () => checkQueryMapCompleteness({ filters: MetadataFiltersSchema, sorting: MetadataSortingSchema, queryMap: metadataQueryMap }),
	},
	{
		name: "admin users",
		check: () =>
			checkQueryMapCompleteness({
				filters: t.Omit(AdminUsersQuerySchema, [...CONTROLS]),
				sorting: t.Pick(AdminUsersQuerySchema, ["sortBy", "sortOrder"]),
				queryMap: adminUsersQueryMap,
			}),
	},
	{
		name: "worker jobs",
		check: () =>
			checkQueryMapCompleteness({
				filters: t.Omit(AdminWorkerJobsQuerySchema, [...CONTROLS]),
				sorting: t.Pick(AdminWorkerJobsQuerySchema, ["sortBy", "sortOrder"]),
				queryMap: workerJobQueryMap,
			}),
	},
	{
		name: "admin audit",
		check: () =>
			checkQueryMapCompleteness({
				filters: t.Object({
					...t.Omit(AdminAuditQuerySchema, [...AUDIT_CONTROLS]).properties,
					ipAddress: t.Optional(t.String()),
					requestId: t.Optional(t.String()),
				}),
				sorting: t.Pick(AdminAuditQuerySchema, ["sortBy", "sortOrder"]),
				queryMap: adminAuditQueryMap,
			}),
	},
	{
		name: "download jobs",
		check: () =>
			checkQueryMapCompleteness({
				filters: t.Omit(AdminDownloadJobsQuerySchema, [...CONTROLS]),
				sorting: t.Pick(AdminDownloadJobsQuerySchema, ["sortBy", "sortOrder"]),
				queryMap: downloadJobQueryMap,
			}),
	},
];

test.each(maps)("$name query map leaves no filter or sort key unhandled", ({ check }) => {
	expect(check()).toEqual({ missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] });
});
