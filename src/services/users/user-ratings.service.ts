import type { FieldsQuery, PaginationQuery, UserRating, UserRatingFilters, UserRatingSorting } from "@reelvault/sdk/common";
import { userRatingsRepository } from "@/repositories/user-ratings.repository";
import { assertFound, assertProfileId, DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { isNotNullish } from "@/utils/type.utils";

import { invalidateProfileCaches } from "./cache-invalidation.cache";
import { assertMetadataExists } from "./metadata-existence.utils";

/** The SDK DTO plus the exact 0–10 value written alongside the derived 0–2 bucket. */
type UserRatingWithValue = UserRating & { ratingValue: number | null };

interface RateBody {
	metadataId: string;
	rating?: number | null | undefined;
	ratingValue?: number | null | undefined;
}

/** Buckets the exact 0–10 value onto the profile's 0–2 like scale. */
export function toRatingBucket(value: number): 0 | 1 | 2 {
	if (value < 4) return 0;
	if (value < 7) return 1;

	return 2;
}

export const userRatingsService = {
	serviceName: "UserRatingsService",
	logger: createLogger("UserRatingsService"),

	async getRatings<F extends string>(query?: PaginationQuery & FieldsQuery<F> & UserRatingFilters & UserRatingSorting, profileId?: string) {
		return await runSafely(userRatingsService, "getRatings", async () => {
			assertProfileId(profileId);

			return await userRatingsRepository.findPage({ ...query, profileId });
		});
	},

	async rate(body: RateBody, profileId?: string): Promise<UserRatingWithValue> {
		return await runSafely(userRatingsService, "rate", async () => {
			assertProfileId(profileId);

			await assertMetadataExists([body.metadataId]);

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

			return result;
		});
	},

	async delete(metadataId: string, profileId?: string): Promise<{ success: boolean }> {
		return await runSafely(userRatingsService, "delete", async () => {
			assertProfileId(profileId);
			await userRatingsRepository.deleteForProfileMetadata({ profileId, metadataId });
			invalidateProfileCaches(profileId);

			return { success: true };
		});
	},
};
