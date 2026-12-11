import {
	CreateUserRatingSchema,
	PaginatedResponseSchema,
	ProjectedResponseSchema,
	UpdateUserRatingSchema,
	UserRatingFiltersSchema,
	UserRatingSchema,
	UserRatingSortingSchema,
} from "@reelvault/sdk/common";
import { Elysia } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, listQuerySchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { MetadataIdParams } from "@/api/schemas/common/route-params.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { userRatingsService } from "@/services/users/ratings/user-ratings.service";

/** The active profile's ratings: a 0–10 value or a 0–2 bucket per title. */
export const meRatingsRoutes = new Elysia({ prefix: "/me", tags: ["My Profile & Playback"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"me.userRating.schema": ProjectedResponseSchema(UserRatingSchema),
		"me.userRatings.paginated.schema": PaginatedResponseSchema(ProjectedResponseSchema(UserRatingSchema)),
		"me.userRating.create.body": CreateUserRatingSchema,
		"me.userRating.update.body": UpdateUserRatingSchema,
	})
	.guard({ auth: true, profileRequired: true })
	.get("/ratings", async ({ query, profile }) => await userRatingsService.getRatings(query, requireProfileId(profile)), {
		query: listQuerySchema({ filters: UserRatingFiltersSchema, sorting: UserRatingSortingSchema }),
		response: { ...ROUTE_ERRORS.AUTH, 200: "me.userRatings.paginated.schema" },
		...cached({ maxAge: 10, private: true }),
		detail: { description: "List ratings; `ratingValue` is returned, filters and sort use the 0–2 `rating` bucket." },
	})
	.post("/ratings", async ({ body, profile, status }) => status(201, await userRatingsService.rate(body, requireProfileId(profile))), {
		rateLimit: routeLimit("rating-create", 120),
		body: "me.userRating.create.body",
		response: { ...ROUTE_ERRORS.VALIDATED, 201: "me.userRating.schema" },
		detail: {
			description: "Rate with `ratingValue` (0–10) and/or `rating` (0–2); mismatch fails with `user_rating.value_bucket_mismatch`.",
		},
	})
	.put(
		"/ratings/:metadataId",
		async ({ params, body, profile }) =>
			await userRatingsService.rate({ ...body, metadataId: params.metadataId }, requireProfileId(profile)),
		{
			rateLimit: routeLimit("rating-update", 120),
			params: MetadataIdParams,
			body: "me.userRating.update.body",
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "me.userRating.schema" },
			detail: { description: "Update one rating with POST's rules; a null value clears the number and answers 200." },
		},
	)
	.delete(
		"/ratings/:metadataId",
		async ({ params, profile }) => await userRatingsService.delete(params.metadataId, requireProfileId(profile)),
		{
			rateLimit: routeLimit("rating-delete", 120),
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "success.response" },
			detail: { description: "Remove a rating for the active profile." },
		},
	);
