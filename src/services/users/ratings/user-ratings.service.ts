import {
	type CreateUserRatingRequest,
	type FieldsQuery,
	type IncludeQuery,
	type MetadataWithRelation,
	type PaginationQuery,
	type SelectFields,
	USER_RATING_INCLUDES,
	type UserRating,
	type UserRatingFilters,
	type UserRatingSorting,
} from "@reelvault/sdk/common";

import type { DefinedPage } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { projectedCardsById } from "@/repositories/catalog/new-content.mapper";
import { userRatingsRepository } from "@/repositories/users/user-ratings.repository";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import { invalidateProfileCaches } from "@/services/users/profiles/cache-invalidation.cache";
import { assertMetadataExists } from "@/services/users/profiles/metadata-existence.utils";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { unique } from "@/utils/array/array.utils";
import { assertFound, assertProfileId } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { assertTitleAllowedForProfile } from "./content-rating.service";

const RATING_INCLUDE_NAMES: ReadonlySet<string> = new Set(USER_RATING_INCLUDES);

export const userRatingsService = {
	serviceName: "UserRatingsService",
	logger: createLogger("UserRatingsService"),

	async getRatings<F extends string>(
		query?: PaginationQuery & FieldsQuery<F> & UserRatingFilters & UserRatingSorting & IncludeQuery,
		profileId?: string,
	): Promise<DefinedPage<UserRating> | DefinedPage<SelectFields<UserRating, F> & { metadata?: SelectFields<MetadataWithRelation, F> }>> {
		return await runSafely(userRatingsService, "getRatings", async () => {
			assertProfileId(profileId);
			const { include, ...pageQuery } = query ?? {};
			const includes = parseMetadataIncludes(include, RATING_INCLUDE_NAMES);
			if (!includes.has("metadata")) {
				return await userRatingsRepository.findPage({ ...pageQuery, profileId });
			}

			// `metadataId` drives the card lookup, so the full row is read first and `fields` projects it below.
			const page = await userRatingsRepository.findPage({ ...pageQuery, fields: undefined, profileId });
			if (page.data.length === 0) return page;

			const cardFields = parseFields({ fields: pageQuery.fields });
			const metadataIds = unique(page.data.map((row) => row.metadataId));
			const cards = await metadataRepository.findManyByIdsWithRelations(metadataIds, undefined, {
				fields: cardFields,
			});
			const cardsById = projectedCardsById(cards, cardFields);
			// A repeated id would share one stripped card object across rows; copy
			// it per row so rows never alias-mutate each other.
			const hasDuplicateIds = metadataIds.length !== page.data.length;

			return {
				...page,
				data: page.data.map((row) => {
					const projected = applyFields(row, cardFields);
					const metadata = cardsById.get(row.metadataId);
					if (!metadata) return projected;

					return { ...projected, metadata: hasDuplicateIds ? { ...metadata } : metadata };
				}),
			};
		});
	},

	async rate(body: CreateUserRatingRequest, profileId?: string): Promise<UserRating> {
		return await runSafely(userRatingsService, "rate", async () => {
			assertProfileId(profileId);

			// awaits: sequential — the title must exist and be allowed before its rating is stored
			await assertMetadataExists([body.metadataId]);
			await assertTitleAllowedForProfile(profileId, body.metadataId);

			const result = await userRatingsRepository.upsert({
				profileId,
				metadataId: body.metadataId,
				rating: body.rating,
			});
			assertFound(result, "UserRating", body.metadataId);
			invalidateProfileCaches(profileId);
			pluginEventBus.publish("rating.changed", { profileId, metadataId: body.metadataId, rating: result.rating });

			return { ...result, createdAt: result.createdAt.toISOString(), updatedAt: result.updatedAt.toISOString() };
		});
	},

	async delete(metadataId: string, profileId?: string): Promise<{ success: boolean }> {
		return await runSafely(userRatingsService, "delete", async () => {
			assertProfileId(profileId);
			await userRatingsRepository.deleteForProfileMetadata({ profileId, metadataId });
			invalidateProfileCaches(profileId);
			pluginEventBus.publish("rating.changed", { profileId, metadataId, rating: null });

			return { success: true };
		});
	},
};
