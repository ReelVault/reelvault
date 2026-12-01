import type {
	CreateWatchlist,
	FieldsQuery,
	HydratedWatchlistItem,
	PaginatedResponse,
	PaginationQuery,
	SelectFields,
	Watchlist,
	WatchlistBulkBody,
	WatchlistFilters,
	WatchlistSorting,
	WatchlistStatusesResponse,
} from "@reelvault/sdk/common";
import { createPageResponse, parsePagination } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { metadataRepository } from "@/repositories/metadata.repository";
import { watchlistRepository } from "@/repositories/watchlist.repository";
import { toMap, unique } from "@/utils/array.utils";
import { assertProfileId, DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { isNotNullish } from "@/utils/type.utils";

import { invalidateProfileCaches } from "./cache-invalidation.cache";
import { assertTitleAllowedForProfile, assertTitlesAllowedForProfile } from "./content-rating.service";
import { assertMetadataExists } from "./metadata-existence.utils";
import { allowsAllContent, resolveProfilePolicy } from "./profile-policy.service";
import { allowedMetadataIdsForProfile } from "./profile-rating.service";

/** Hard cap for batch status checks (guards against giant query strings). */
export const MAX_STATUSES_IDS = 500;

/** A restricted read walks the unfiltered list in bounded pages before slicing it. */
const MAX_RATING_READ_PAGE = 500;

class WatchlistService {
	readonly serviceName = "WatchlistService";
	readonly logger = createLogger("WatchlistService");

	async getAll<F extends string>(
		query?: PaginationQuery & FieldsQuery<F> & WatchlistFilters & WatchlistSorting & { hydrate?: boolean },
		profileId?: string,
	): Promise<PaginatedResponse<SelectFields<Watchlist, F>> | PaginatedResponse<HydratedWatchlistItem>> {
		return await runSafely(this, "getAll", async () => {
			assertProfileId(profileId);
			const { hydrate, fields, watched: clientWatched, ...pageQuery } = query ?? {};
			// `watched` is rebound to the viewer profile here: a query-string profileId
			// (or a second profile's watched state) can never steer this filter.
			const watched = clientWatched === undefined ? {} : { watched: { profileId, watched: clientWatched } };
			const readQuery = { ...pageQuery, ...watched, profileId };
			const policy = await resolveProfilePolicy(profileId);

			if (allowsAllContent(policy)) {
				// Hydration returns full watchlist rows plus their metadata cards; a field
				// projection would drop `profileId`/`updatedAt`, which the hydrated
				// response schema requires — so `fields` is ignored in that mode.
				const page = await watchlistRepository.findPage({
					...readQuery,
					...(hydrate || fields === undefined ? {} : { fields }),
				});
				return await this.hydrateOrProject(page, hydrate, fields);
			}

			// A restricted policy is applied to every row before the page is cut:
			// `fields` cannot hide the metadata id from the filter, and `limit` only
			// ever selects from titles the profile may see.
			const probe = await watchlistRepository.findPage({ ...readQuery, limit: 1, page: 1 });
			const all: Watchlist[] = [];
			for (let pageNumber = 1; pageNumber <= Math.ceil(probe.total / MAX_RATING_READ_PAGE); pageNumber++) {
				const chunk = await watchlistRepository.findPage({ ...readQuery, limit: MAX_RATING_READ_PAGE, page: pageNumber });
				all.push(...chunk.data);
			}
			const allowed = await allowedMetadataIdsForProfile(
				profileId,
				all.map((item) => item.metadataId),
				policy,
			);
			const visible = all.filter((item) => allowed.has(item.metadataId));
			const pagination = parsePagination(query ?? {});

			return await this.hydrateOrProject(
				createPageResponse({
					total: visible.length,
					pagination,
					data: visible.slice(pagination.offset, pagination.offset + pagination.limit),
				}),
				hydrate,
				fields,
			);
		});
	}

	private async hydrateOrProject<F extends string>(
		page: PaginatedResponse<Watchlist>,
		hydrate: boolean | undefined,
		fields: F | undefined,
	): Promise<PaginatedResponse<SelectFields<Watchlist, F>> | PaginatedResponse<HydratedWatchlistItem>> {
		if (!hydrate || page.data.length === 0) {
			const projected = page.data.map((row) => applyFields(row, parseFields({ fields })));

			return { ...page, data: projected };
		}

		// One batched card fetch replaces the client's second request (the old
		// list→metadata waterfall). Titles missing their metadata row (deleted
		// from the catalog) drop out, matching what the hydration used to return.
		const cards = await metadataRepository.findManyByIdsWithRelations(unique(page.data.map((item) => item.metadataId)));
		const cardsById = toMap(cards, (card) => card.id);
		const data = page.data
			.map((item) => {
				const metadata = cardsById.get(item.metadataId);
				return metadata ? { ...item, metadata } : undefined;
			})
			.filter((item) => isNotNullish(item));

		return { ...page, data };
	}

	async add(metadataId: string, profileId?: string) {
		return await runSafely(this, "add", async () => {
			assertProfileId(profileId);
			// awaits: sequential — the metadata must exist and be allowed before it is added to the watchlist
			await assertMetadataExists([metadataId]);
			await assertTitleAllowedForProfile(profileId, metadataId);

			await watchlistRepository.insert({ values: { profileId, metadataId } });
			invalidateProfileCaches(profileId);

			return { success: true as const, added: true as const };
		});
	}

	async remove(metadataId: string, profileId?: string) {
		return await runSafely(this, "remove", async () => {
			assertProfileId(profileId);

			await watchlistRepository.remove(profileId, metadataId);
			invalidateProfileCaches(profileId);

			return { success: true as const, removed: true as const };
		});
	}

	/**
	 * Adds and removes several titles in one request. A title missing from the catalog
	 * refuses the whole batch, so a stale id cannot leave it half applied.
	 */
	async bulkUpdate(body: WatchlistBulkBody, profileId?: string) {
		return await runSafely(this, "bulkUpdate", async () => {
			assertProfileId(profileId);
			const add = unique(body.add ?? []);
			const remove = unique(body.remove ?? []);
			const removing = new Set(remove);
			const both = add.find((metadataId) => removing.has(metadataId));
			if (both !== undefined) {
				throw new DomainError("validation", "A title cannot be added and removed in the same request", {
					code: "watchlist.bulk_conflict",
					params: { metadataId: both },
				});
			}

			// awaits: sequential — a failed existence or rating check stops the removal, so the list is never half-updated
			await assertMetadataExists(add);
			await assertTitlesAllowedForProfile(profileId, add);
			const added = await watchlistRepository.insertMany(profileId, add);
			const removed = await watchlistRepository.removeMany(profileId, remove);
			invalidateProfileCaches(profileId);

			return { success: true as const, added, removed };
		});
	}

	async clear(profileId?: string) {
		return await runSafely(this, "clear", async () => {
			assertProfileId(profileId);

			const removed = await watchlistRepository.clear(profileId);
			invalidateProfileCaches(profileId);

			return { success: true as const, removed };
		});
	}

	async isWatchlisted(metadataId: string, profileId?: string) {
		return await runSafely(this, "isWatchlisted", async () => {
			if (!profileId) return { inWatchlist: false };

			const exists = await watchlistRepository.isWatchlisted(profileId, metadataId);

			return { inWatchlist: exists };
		});
	}

	async getStatuses(metadataIds: string[], profileId?: string): Promise<WatchlistStatusesResponse> {
		return await runSafely(this, "getStatuses", async () => {
			const uniqueIds = unique(metadataIds).slice(0, MAX_STATUSES_IDS);
			if (!profileId || uniqueIds.length === 0) {
				return { statuses: uniqueIds.map((metadataId) => ({ metadataId, inWatchlist: false })) };
			}

			const watchlisted = await watchlistRepository.findWatchlistedIds(profileId, uniqueIds);

			return { statuses: uniqueIds.map((metadataId) => ({ metadataId, inWatchlist: watchlisted.has(metadataId) })) };
		});
	}

	async toggle(body: CreateWatchlist, profileId?: string) {
		return await runSafely(this, "toggle", async () => {
			assertProfileId(profileId);
			// awaits: sequential — the metadata must exist before its current state decides whether the toggle adds
			await assertMetadataExists([body.metadataId]);
			const inWatchlist = await watchlistRepository.isWatchlisted(profileId, body.metadataId);
			// Removing a title a policy now hides must stay possible; only the add direction needs the ceiling.
			if (!inWatchlist) await assertTitleAllowedForProfile(profileId, body.metadataId);

			const result = await watchlistRepository.toggle({ metadataId: body.metadataId, profileId });
			invalidateProfileCaches(profileId);

			return result;
		});
	}
}

export const watchlistService = new WatchlistService();
