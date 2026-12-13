import type {
	FieldsQuery,
	MetadataWithRelation,
	PaginatedResponse,
	PaginationQuery,
	SelectFields,
	Watchlist,
	WatchlistCounts,
	WatchlistFilters,
	WatchlistSorting,
} from "@reelvault/sdk/common";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { projectedCardsById } from "@/repositories/catalog/new-content.mapper";
import { watchlistRepository } from "@/repositories/users/watchlist.repository";
import { invalidateProfileCaches } from "@/services/users/profiles/cache-invalidation.cache";
import { assertMetadataExists } from "@/services/users/profiles/metadata-existence.utils";
import {
	assertTitleAllowedForProfile,
	assertTitlesAllowedForProfile,
	contentRatingPolicyForProfile,
} from "@/services/users/ratings/content-rating.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { unique } from "@/utils/array/array.utils";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { isNotNullish } from "@/utils/types/type.utils";

/** Hard cap for batch status checks (guards against giant query strings). */
export const MAX_STATUSES_IDS = 500;

class WatchlistService {
	readonly serviceName = "WatchlistService";
	readonly logger = createLogger("WatchlistService");

	async getAll<F extends string>(
		query?: PaginationQuery & FieldsQuery<F> & WatchlistFilters & WatchlistSorting & { hydrate?: boolean },
		profileId?: string,
	): Promise<
		(PaginatedResponse<SelectFields<Watchlist, F>> | PaginatedResponse<Watchlist & { metadata: SelectFields<MetadataWithRelation, F> }>) & {
			counts: WatchlistCounts;
		}
	> {
		return await runSafely(this, "getAll", async () => {
			assertProfileId(profileId);
			const { hydrate, fields, watched: clientWatched, ...pageQuery } = query ?? {};
			// `watched` is rebound to the viewer profile here: a query-string profileId
			// (or a second profile's watched state) can never steer this filter.
			const watched = clientWatched === undefined ? {} : { watched: { profileId, watched: clientWatched } };
			const readQuery = { ...pageQuery, ...watched, profileId };
			// A restricted policy is applied by SQL before the page is cut:
			// `fields` cannot hide the metadata id from the filter, and `limit` only
			// ever selects from titles the profile may see.
			const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);

			// Hydration returns full watchlist rows plus their metadata cards; the
			// row query stays unprojected in that mode (it needs `metadataId` and
			// the hydrated response schema requires the full row) — `fields`
			// projects the card instead, in `hydrateOrProject`.
			const [page, counts] = await Promise.all([
				watchlistRepository.findPage({
					...readQuery,
					...(contentRatingPolicy ? { contentRatingPolicy } : {}),
					...(hydrate || fields === undefined ? {} : { fields }),
				}),
				watchlistRepository.countByType({ ...readQuery, ...(contentRatingPolicy ? { contentRatingPolicy } : {}) }),
			]);

			const result = await this.hydrateOrProject(page, hydrate, fields);

			return { ...result, counts };
		});
	}

	private async hydrateOrProject<F extends string>(
		page: PaginatedResponse<Watchlist>,
		hydrate: boolean | undefined,
		fields: F | undefined,
	): Promise<
		PaginatedResponse<SelectFields<Watchlist, F>> | PaginatedResponse<Watchlist & { metadata: SelectFields<MetadataWithRelation, F> }>
	> {
		if (!hydrate || page.data.length === 0) {
			// Parse once for the whole page; an empty page never parses (a refused
			// fields string on an empty page returned the empty page before).
			const projectedFields = page.data.length === 0 ? undefined : parseFields({ fields });
			const projected = page.data.map((row) => applyFields(row, projectedFields));

			return { ...page, data: projected };
		}

		// One batched card fetch replaces the client's second request (the old
		// list→metadata waterfall). Titles missing their metadata row (deleted
		// from the catalog) drop out, matching what the hydration used to return.
		// `fields` projects the card only; an absent `fields` returns the full card.
		const cardFields = parseFields({ fields });
		const metadataIds = unique(page.data.map((item) => item.metadataId));
		const cards = await metadataRepository.findManyByIdsWithRelations(metadataIds, undefined, {
			fields: cardFields,
		});
		const cardsById = projectedCardsById(cards, cardFields);
		// A repeated id would share one stripped card object across rows; copy
		// it per row so rows never alias-mutate each other.
		const hasDuplicateIds = metadataIds.length !== page.data.length;
		const data = page.data
			.map((item) => {
				const metadata = cardsById.get(item.metadataId);

				return metadata ? { ...item, metadata: hasDuplicateIds ? { ...metadata } : metadata } : undefined;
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
			pluginEventBus.publish("watchlist.changed", { profileId, metadataIds: [metadataId], action: "added" });

			return { success: true as const, added: true as const };
		});
	}

	async remove(metadataId: string, profileId?: string) {
		return await runSafely(this, "remove", async () => {
			assertProfileId(profileId);

			await watchlistRepository.remove(profileId, metadataId);
			invalidateProfileCaches(profileId);
			pluginEventBus.publish("watchlist.changed", { profileId, metadataIds: [metadataId], action: "removed" });

			return { success: true as const, removed: true as const };
		});
	}

	/**
	 * Adds and removes several titles in one request. A title missing from the catalog
	 * refuses the whole batch, so a stale id cannot leave it half applied.
	 */
	async bulkUpdate(body: { add?: string[]; remove?: string[] }, profileId?: string) {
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
			if (add.length > 0) pluginEventBus.publish("watchlist.changed", { profileId, metadataIds: add, action: "added" });
			if (remove.length > 0) pluginEventBus.publish("watchlist.changed", { profileId, metadataIds: remove, action: "removed" });

			return { success: true as const, added, removed };
		});
	}

	async clear(profileId?: string) {
		return await runSafely(this, "clear", async () => {
			assertProfileId(profileId);

			const removedMetadataIds = await watchlistRepository.clear(profileId);
			invalidateProfileCaches(profileId);
			if (removedMetadataIds.length > 0) {
				pluginEventBus.publish("watchlist.changed", { profileId, metadataIds: removedMetadataIds, action: "cleared" });
			}

			return { success: true as const, removed: removedMetadataIds.length };
		});
	}

	async isWatchlisted(metadataId: string, profileId?: string) {
		return await runSafely(this, "isWatchlisted", async () => {
			if (!profileId) return { inWatchlist: false };

			const exists = await watchlistRepository.isWatchlisted(profileId, metadataId);

			return { inWatchlist: exists };
		});
	}

	async getStatuses(metadataIds: string[], profileId?: string): Promise<{ statuses: Array<{ metadataId: string; inWatchlist: boolean }> }> {
		return await runSafely(this, "getStatuses", async () => {
			const uniqueIds = unique(metadataIds).slice(0, MAX_STATUSES_IDS);
			if (!profileId || uniqueIds.length === 0) {
				return { statuses: uniqueIds.map((metadataId) => ({ metadataId, inWatchlist: false })) };
			}

			const watchlisted = await watchlistRepository.findWatchlistedIds(profileId, uniqueIds);

			return { statuses: uniqueIds.map((metadataId) => ({ metadataId, inWatchlist: watchlisted.has(metadataId) })) };
		});
	}
}

export const watchlistService = new WatchlistService();
