import type {
	CreateUserRatingRequest,
	FieldsQuery,
	IncludeQuery,
	MetadataWithRelation,
	PaginatedResponse,
	PaginationQuery,
	SelectFields,
	UserRating,
	UserRatingFilters,
	UserRatingSorting,
} from "@reelvault/sdk/common";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { userRatingsRepository } from "@/repositories/users/user-ratings.repository";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import { invalidateProfileCaches } from "@/services/users/profiles/cache-invalidation.cache";
import { assertMetadataExists } from "@/services/users/profiles/metadata-existence.utils";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { toMap, unique } from "@/utils/array/array.utils";
import { assertFound, assertProfileId, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { isNotNullish } from "@/utils/types/type.utils";
import { assertTitleAllowedForProfile } from "./content-rating.service";

/** Buckets the exact 0–10 value onto the profile's 0–2 like scale. */
export function toRatingBucket(value: number): 0 | 1 | 2 {
	if (value < 4) return 0;
	if (value < 7) return 1;

	return 2;
}

const RATING_INCLUDE_NAMES: ReadonlySet<string> = new Set(["metadata"]);

export const userRatingsService = {
	serviceName: "UserRatingsService",
	logger: createLogger("UserRatingsService"),

	async getRatings<F extends string>(
		query?: PaginationQuery & FieldsQuery<F> & UserRatingFilters & UserRatingSorting & IncludeQuery,
		profileId?: string,
	): Promise<
		PaginatedResponse<UserRating> | PaginatedResponse<SelectFields<UserRating, F> & { metadata?: SelectFields<MetadataWithRelation, F> }>
	> {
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
			const cards = await metadataRepository.findManyByIdsWithRelations(unique(page.data.map((row) => row.metadataId)), undefined, {
				fields: cardFields,
			});
			const cardsById = toMap(cards, (card) => card.id);

			return {
				...page,
				data: page.data.map((row) => {
					const projected = applyFields(row, cardFields);
					const metadata = cardsById.get(row.metadataId);
					if (!metadata) return projected;

					return { ...projected, metadata: applyFields(metadata, cardFields) };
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

			const value = body.ratingValue;
			let rating: number;
			if (isNotNullish(value)) {
				rating = toRatingBucket(value);
				if (isNotNullish(body.rating) && body.rating !== rating) {
					throw new DomainError("validation", "Rating value disagrees with its bucket", {
						code: "user_rating.value_bucket_mismatch",
						params: { ratingValue: value, rating: body.rating, derived: rating },
					});
				}
			} else if (isNotNullish(body.rating)) {
				rating = body.rating;
			} else if (value === null) {
				const stored = await userRatingsRepository.findByProfileAndMetadata(profileId, body.metadataId);
				if (!stored) {
					throw new DomainError("validation", "A rating bucket is required", { code: "user_rating.rating_required" });
				}
				rating = stored.rating;
			} else {
				throw new DomainError("validation", "A rating or exact value is required", { code: "user_rating.rating_required" });
			}

			const result = await userRatingsRepository.upsert({
				profileId,
				metadataId: body.metadataId,
				rating,
				ratingValue: isNotNullish(value) ? value : null,
			});
			assertFound(result, "UserRating", body.metadataId);
			invalidateProfileCaches(profileId);
			pluginEventBus.publish("rating.changed", { profileId, metadataId: body.metadataId, rating: result.rating });

			return result;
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
