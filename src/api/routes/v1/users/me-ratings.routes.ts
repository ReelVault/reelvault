import {
	CreateUserRatingSchema,
	IncludeQuerySchema,
	MetadataWithRelationSchema,
	PageResponseSchema,
	UpdateUserRatingSchema,
	UserRatingFiltersSchema,
	UserRatingSchema,
	UserRatingSortingSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, listQuerySchema, projectedResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { MetadataIdParams } from "@/api/schemas/common/route-params.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { userRatingsService } from "@/services/users/ratings/user-ratings.service";

/** The active profile's ratings: a 0–2 bucket per title. */
export const meRatingsRoutes = new Elysia({ prefix: "/me", tags: ["My Profile & Playback"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"me.userRating.schema": projectedResponseSchema(UserRatingSchema),
		"me.userRatings.paginated.schema": PageResponseSchema(
			projectedResponseSchema(t.Composite([UserRatingSchema, t.Object({ metadata: t.Optional(MetadataWithRelationSchema) })])),
		),
		"me.userRating.create.body": CreateUserRatingSchema,
		"me.userRating.update.body": UpdateUserRatingSchema,
	})
	.guard({ auth: true, profileRequired: true })
	.get("/ratings", async ({ query, profile }) => await userRatingsService.getRatings(query, requireProfileId(profile)), {
		query: t.Composite([listQuerySchema({ filters: UserRatingFiltersSchema, sorting: UserRatingSortingSchema }), IncludeQuerySchema]),
		response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: "me.userRatings.paginated.schema" },
		...cached({ maxAge: 10, private: true }),
		detail: {
			operationId: "listMeRatings",
			summary: "List the active profile's ratings",
			description:
				"List ratings; filters and sort use the 0–2 `rating` bucket. `include=metadata` adds each rating's title card, projected by `fields`.",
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
			detail: {
				operationId: "rateMetadata",
				summary: "Rate a title",
				description: "Creates or replaces the active profile's rating of the title. Send `rating` (0 = disliked, 1 = liked, 2 = loved).",
			},
		},
	)
	.delete(
		"/ratings/:metadataId",
		async ({ params, profile, set }) => {
			await userRatingsService.delete(params.metadataId, requireProfileId(profile));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("rating-delete", 120),
			params: MetadataIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteMeRating",
				summary: "Remove a rating for the active profile",
				description: "Remove a rating for the active profile.",
			},
		},
	);
