import type { FieldsQuery, PaginationQuery, UserRating, UserRatingFilters, UserRatingSorting } from "@reelvault/sdk/common";
import { userRatingsRepository } from "@/repositories/user-ratings.repository";
import { assertFound, assertProfileId } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { runSafely } from "@/utils/safe-execute.utils";

import { invalidateProfileCaches } from "./cache-invalidation.cache";
import { assertMetadataExists } from "./metadata-existence.utils";

/** The SDK DTO plus the exact 0–10 value written alongside the derived 0–2 bucket. */
type UserRatingWithValue = UserRating & { ratingValue: number | null };

interface RateBody {
	metadataId: string;
	rating: number;
	ratingValue?: number | null | undefined;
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

			// awaits: sequential — the catalog id is checked before the rating is written
			await assertMetadataExists([body.metadataId]);

			const result = await userRatingsRepository.upsert({
				profileId,
				metadataId: body.metadataId,
				rating: body.rating,
				ratingValue: body.ratingValue,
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
