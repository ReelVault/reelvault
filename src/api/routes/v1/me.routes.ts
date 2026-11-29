import {
	BatchSmartPlayResponseSchema,
	CreateWatchedHistorySchema,
	CreateWatchlistSchema,
	InsightsRangeSchema,
	ProfileInsightsSchema,
	ProjectedResponseSchema,
	SessionResponseSchema,
	StreamPrefsSchema,
	UpdatePlaybackProgressSchema,
	UserRatingFiltersSchema,
	UserRatingSortingSchema,
	WatchedHistoryFiltersSchema,
	WatchedHistorySortingSchema,
	WatchedHistoryWithRelationsSchema,
	WatchlistBulkBodySchema,
	WatchlistBulkResponseSchema,
	WatchlistClearResponseSchema,
	WatchlistFiltersSchema,
	WatchlistSchema,
	WatchlistSortingSchema,
	WatchlistStatusesResponseSchema,
	WatchStateBulkResultSchema,
	WatchStateBulkSchema,
	WatchStateScopeSchema,
	WatchStatusesResponseSchema,
	WrappedInsightsSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/rate-limit.middleware";
import { cached } from "@/api/middleware/response-cache.middleware";
import {
	BinaryResponseSchema,
	commonModel,
	cursorListQuerySchema,
	FieldsSchema,
	listQuerySchema,
	PaginatedResponseSchema,
	PaginationSchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common.schema";
import { continueWatchingQuerySchema, continueWatchingResponseSchema } from "@/api/schemas/continue-watching.schema";
import { MediaFileIdParams, MetadataIdParams } from "@/api/schemas/route-params.schema";
import {
	EpisodeOrderBodySchema,
	SeriesEpisodeOrderResponseSchema,
	SeriesSpecialsResponseSchema,
	SmartPlayWithSpecialsResponseSchema,
	SpecialsPolicySchema,
} from "@/api/schemas/series-preferences.schema";
import {
	CreateUserRatingWithValueSchema,
	MetadataPlaybackProgressWithRatingSchema,
	UpdateUserRatingWithValueSchema,
	UserRatingWithValueSchema,
} from "@/api/schemas/user-rating.schema";
import { hydratedWatchlistPaginatedSchema, watchlistPaginatedSchema, watchlistResponseSchema } from "@/api/schemas/watchlist.schema";
import { assertRouteMediaAccess, assertRouteMediaAccessMany, requireProfileId } from "@/api/utils/access-context.utils";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { authService } from "@/services/auth/auth.service";
import { playbackProgressService } from "@/services/playback/playback-progress.service";
import { seriesPreferencesService } from "@/services/playback/series-preferences.service";
import { historyExportService } from "@/services/users/history-export.service";
import { userRatingsService } from "@/services/users/user-ratings.service";
import { watchedHistoryService } from "@/services/users/watched-history.service";
import { MAX_STATUSES_IDS, watchlistService } from "@/services/users/watchlist.service";
import { splitCommaList } from "@/utils/array.utils";
import { DomainError } from "@/utils/domain.errors";

/** The comma-separated title ids of a batch status read; more than the cap is refused with `code`. */
function statusIds(ids: string, code: string): string[] {
	const metadataIds = splitCommaList(ids);
	if (metadataIds.length > MAX_STATUSES_IDS) {
		throw new DomainError("validation", "Too many titles in one status request", { code, params: { limit: MAX_STATUSES_IDS } });
	}

	return metadataIds;
}

export const meRoutes = new Elysia({ prefix: "/me", tags: ["My Profile & Playback"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"me.session.response": SessionResponseSchema,

		"me.watchlist.schema": ProjectedResponseSchema(WatchlistSchema),
		"me.watchlist.paginated.schema": watchlistPaginatedSchema,
		"me.watchlist.hydrated.paginated.schema": hydratedWatchlistPaginatedSchema,
		"me.playback-suggestions.batch.response": BatchSmartPlayResponseSchema,
		"me.playback-suggestions.response": SmartPlayWithSpecialsResponseSchema,
		"me.series-specials.response": SeriesSpecialsResponseSchema,
		"me.series-order.body": EpisodeOrderBodySchema,
		"me.series-order.response": SeriesEpisodeOrderResponseSchema,
		"me.watchlist.toggle.body": CreateWatchlistSchema,
		"me.watchlist.toggle.response": t.Object({ added: t.Boolean() }),
		"me.watchlist.bulk.body": WatchlistBulkBodySchema,
		"me.watchlist.bulk.response": WatchlistBulkResponseSchema,
		"me.watchlist.clear.response": WatchlistClearResponseSchema,
		"me.watchlist.status.response": t.Object({ inWatchlist: t.Boolean() }),
		"me.watchlist.statuses.response": WatchlistStatusesResponseSchema,
		"me.watchStatuses.response": WatchStatusesResponseSchema,

		"me.watchedHistory.schema": WatchedHistoryWithRelationsSchema,
		// Field projections omit properties at any depth, so the list item is deep-partial.
		"me.watchedHistory.paginated.schema": PaginatedResponseSchema(ProjectedResponseSchema(WatchedHistoryWithRelationsSchema)),
		"me.watchedHistory.sync.body": CreateWatchedHistorySchema,
		"me.watchedHistory.isWatched.response": t.Object({ watched: t.Boolean() }),

		"me.userRating.schema": ProjectedResponseSchema(UserRatingWithValueSchema),
		"me.userRatings.paginated.schema": PaginatedResponseSchema(ProjectedResponseSchema(UserRatingWithValueSchema)),
		"me.userRating.create.body": CreateUserRatingWithValueSchema,
		"me.userRating.update.body": UpdateUserRatingWithValueSchema,
	})
	// The profile picker calls `GET /me` before a profile is selected, so this
	// route requires a session but not a profile. Every route below the second
	// guard does require one.
	.guard({ auth: true })
	.get("/", async ({ session, user, profile }) => await authService.getMe(session, user, profile), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "me.session.response" },
		detail: {
			description: "Returns information about current user, session, and active profile (null before a profile is selected).",
		},
	})
	.guard({ auth: true, profileRequired: true })

	// --- PLAYBACK & CONTINUE WATCHING ---
	.get(
		"/continue-watching",
		async ({ query, profile }) =>
			await playbackProgressService.getContinueWatching(requireProfileId(profile), query.limit, {
				sortBy: query.sortBy,
				sortOrder: query.sortOrder,
				includeDismissed: query.includeDismissed,
			}),
		{
			query: continueWatchingQuerySchema,
			response: { ...ROUTE_ERRORS.AUTH, 200: continueWatchingResponseSchema },
			...cached({ maxAge: 10, private: true }),
			detail: {
				description:
					"Retrieve items to continue watching for the active profile. `sortBy` accepts lastWatched (default), title, addedAt or pinned; `sortOrder` accepts asc or desc. Pinned titles are always listed first and carry `pinned: true`. `includeDismissed=true` adds paused titles with their `dismissedAt` stamp.",
			},
		},
	)
	.put(
		"/continue-watching/pins/:metadataId",
		async ({ params, profile }) => await playbackProgressService.setContinueWatchingPin(params.metadataId, true, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "success.response" },
			detail: { description: "Pin a title to the top of Continue Watching for the active profile." },
		},
	)
	.delete(
		"/continue-watching/pins/:metadataId",
		async ({ params, profile }) =>
			await playbackProgressService.setContinueWatchingPin(params.metadataId, false, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "success.response" },
			detail: { description: "Remove a title from the active profile's Continue Watching pins." },
		},
	)
	.delete(
		"/continue-watching/:metadataId",
		async ({ params, profile }) => await playbackProgressService.dismissContinueWatching(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "success.response" },
			detail: {
				description: "Remove a title from Continue Watching. Resume positions are kept; the title returns once it is played again.",
			},
		},
	)
	.get(
		"/playback-progress/:metadataId",
		async ({ params, profile }) => await playbackProgressService.getPlaybackProgress(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: MetadataPlaybackProgressWithRatingSchema },
			...cached({ maxAge: 10, private: true }),
			detail: {
				description:
					"Retrieve playback progress for a specific title, including per-file saved progress resolved server-side (fileProgress).",
			},
		},
	)
	.put(
		"/media-files/:mediaFileId/playback-progress",
		async ({ params, body, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await playbackProgressService.updatePlaybackProgress(params.mediaFileId, body, requireProfileId(profile));
		},
		{
			params: MediaFileIdParams,
			body: UpdatePlaybackProgressSchema,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "success.response" },
			detail: { description: "Update playback progress position for a media file." },
		},
	)
	.get(
		"/stream-prefs/:mediaFileId",
		async ({ params, user, profile }) => {
			// awaits: sequential — the access check must pass before any preference is read
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);
			const prefs = await playbackProgressService.getStreamPrefs(params.mediaFileId, requireProfileId(profile));

			return { audioLanguage: prefs?.audioLanguage ?? null, subtitleLanguage: prefs?.subtitleLanguage ?? null };
		},
		{
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: StreamPrefsSchema },
			detail: {
				description:
					"Audio/subtitle languages the user picked for this title or series — clients apply them when starting the next episode.",
			},
		},
	)
	.delete(
		"/media-files/:mediaFileId/playback-progress",
		async ({ params, query, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await playbackProgressService.resetPlaybackProgress(params.mediaFileId, requireProfileId(profile), query.scope);
		},
		{
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "success.response" },
			query: t.Object({ scope: t.Optional(WatchStateScopeSchema) }),
			detail: {
				description:
					"Reset playback progress. `scope=file` clears only this media file; the default `title` clears every file of its title (all versions of a movie, all episodes of a series).",
			},
		},
	)
	.get(
		"/playback-suggestions",
		async ({ query, profile }) => {
			// The detail promises up to 50 ids; trim before the batch lookup.
			const ids = splitCommaList(query.metadataIds).slice(0, 50);

			return await playbackProgressService.getSmartPlayBatch(ids, requireProfileId(profile));
		},
		{
			query: t.Object({ metadataIds: t.String({ maxLength: 2000 }) }),
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.playback-suggestions.batch.response" },
			detail: { description: "Batch smart-play suggestions + watchlist flags for card grids (max 50 ids)." },
		},
	)
	.get(
		"/playback-suggestions/:metadataId",
		async ({ params, profile }) => await playbackProgressService.getSmartPlay(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "me.playback-suggestions.response" },
			detail: { description: "Get smart play / next episode playback suggestion and the title's specials count." },
		},
	)
	.get(
		"/series-preferences/:metadataId",
		async ({ params, profile }) => await seriesPreferencesService.getSpecialsSettings(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.series-specials.response" },
			detail: { description: "Get the active profile's specials policy and count for one series." },
		},
	)
	.put(
		"/series-preferences/:metadataId",
		async ({ params, body, profile }) =>
			await seriesPreferencesService.setSpecialsPolicy(params.metadataId, body.policy, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			body: t.Object({ policy: SpecialsPolicySchema }),
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.series-specials.response" },
			detail: {
				description:
					"Set how the active profile shows a series' specials: `separate` (default), `seasonZero` or `hidden`. Returns the effective policy and specials count.",
			},
		},
	)
	.get(
		"/series-preferences/:metadataId/order",
		async ({ params, profile }) => await seriesPreferencesService.getOrderSettings(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.series-order.response" },
			detail: { description: "Get the active profile's effective episode order for one series." },
		},
	)
	.put(
		"/series-preferences/:metadataId/order",
		async ({ params, body, profile }) =>
			await seriesPreferencesService.setEpisodeOrder(
				params.metadataId,
				{ mode: body.mode, episodeIds: body.episodeIds ?? [] },
				requireProfileId(profile),
			),
		{
			params: MetadataIdParams,
			body: "me.series-order.body",
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.series-order.response" },
			detail: {
				description:
					"Set the active profile's episode order: `airing` (default), `dvd`, `absolute` or `manual` with an explicit `episodeIds` list. Returns the effective order.",
			},
		},
	)

	// --- WATCHLIST ---
	.get("/watchlist", async ({ query, profile }) => await watchlistService.getAll(query, requireProfileId(profile)), {
		query: t.Composite([
			PaginationSchema,
			FieldsSchema,
			WatchlistFiltersSchema,
			WatchlistSortingSchema,
			t.Object({ hydrate: t.Optional(t.Union([t.Boolean(), t.BooleanString()])) }),
		]),
		response: {
			...ROUTE_ERRORS.AUTH,
			200: watchlistResponseSchema,
		},
		...cached({ maxAge: 10, private: true }),
		detail: {
			description:
				"Retrieve watchlist items for the active profile. With hydrate=true every item embeds its full metadata card (single-request hydration); `fields` is ignored in that mode.",
		},
	})
	.post("/watchlist", async ({ body, profile }) => await watchlistService.add(body.metadataId, requireProfileId(profile)), {
		body: t.Object({ metadataId: t.String() }),
		response: { ...ROUTE_ERRORS.AUTH, 200: "success.response" },
		detail: { description: "Add a title to the watchlist." },
	})
	.delete("/watchlist", async ({ profile }) => await watchlistService.clear(requireProfileId(profile)), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "me.watchlist.clear.response" },
		detail: { description: "Remove every title from the watchlist of the active profile." },
	})
	.delete(
		"/watchlist/:metadataId",
		async ({ params, profile }) => await watchlistService.remove(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "success.response" },
			detail: { description: "Remove a title from the watchlist." },
		},
	)
	// Static segment BEFORE :metadataId (the router must prefer "statuses" over the param).
	.get(
		"/watchlist/statuses",
		async ({ query, profile }) =>
			await watchlistService.getStatuses(statusIds(query.ids, "watchlist.statuses_too_many"), requireProfileId(profile)),
		{
			query: t.Object({ ids: t.String({ maxLength: MAX_STATUSES_IDS * 80 }) }),
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.watchlist.statuses.response" },
			...cached({ maxAge: 10, private: true }),
			detail: { description: "Batch check which titles are in the watchlist for the active profile." },
		},
	)
	.get(
		"/watch-statuses",
		async ({ query, profile }) =>
			await playbackProgressService.getWatchStatuses(statusIds(query.ids, "watch_statuses.too_many"), requireProfileId(profile)),
		{
			query: t.Object({ ids: t.String({ maxLength: MAX_STATUSES_IDS * 80 }) }),
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.watchStatuses.response" },
			...cached({ maxAge: 10, private: true }),
			detail: {
				description:
					"Batch check whether the active profile watched, started or has not started each title. A series counts as watched only when every episode is watched.",
			},
		},
	)
	.get(
		"/watchlist/:metadataId",
		async ({ params, profile }) => await watchlistService.isWatchlisted(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.watchlist.status.response" },
			detail: { description: "Check if a title is in the watchlist." },
		},
	)
	.post("/watchlist/bulk", async ({ body, profile }) => await watchlistService.bulkUpdate(body, requireProfileId(profile)), {
		body: "me.watchlist.bulk.body",
		response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "me.watchlist.bulk.response" },
		detail: { description: "Add and remove several titles of the active profile in one request (up to 500 of each)." },
	})
	.post("/watchlist/toggle", async ({ body, profile }) => await watchlistService.toggle(body, requireProfileId(profile)), {
		body: "me.watchlist.toggle.body",
		response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "me.watchlist.toggle.response" },
		detail: { description: "Toggle an item in the watchlist for the active profile." },
	})

	.post(
		"/watch-state/bulk",
		async ({ body, user, profile }) => {
			await assertRouteMediaAccessMany({ user, profile }, body.mediaFileIds);

			return await playbackProgressService.setWatchStateBulk(body, requireProfileId(profile));
		},
		{
			body: WatchStateBulkSchema,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: WatchStateBulkResultSchema },
			detail: {
				description:
					"Mark up to 500 media files of the active profile watched (finished, as a single update does) or unwatched (their progress is removed). Unknown ids reject the whole request.",
			},
		},
	)

	// --- WATCHED HISTORY ---
	.get(
		"/history/export",
		async ({ query, profile, request }) => {
			const exported = await historyExportService.createExport({
				profileId: requireProfileId(profile),
				format: query.format,
				from: query.from,
				to: query.to,
				signal: request.signal,
			});

			return attachmentResponse(exported.body, {
				filename: exported.filename,
				contentType: exported.contentType,
				headers: { "Cache-Control": "private, no-store" },
			});
		},
		{
			query: t.Object({
				format: t.Optional(t.String({ maxLength: 32 })),
				from: t.Optional(t.String({ maxLength: 64 })),
				to: t.Optional(t.String({ maxLength: 64 })),
			}),
			rateLimit: routeLimit("me-history-export", 5),
			response: { ...ROUTE_ERRORS.VALIDATED, ...BinaryResponseSchema },
			detail: {
				description:
					"Stream the active profile's watch history as CSV (default) or JSON, newest first. Optional ISO `from`/`to` bounds are inclusive. Completion events already present in watched history are not repeated.",
			},
		},
	)
	.get("/watched-history", async ({ query, profile }) => await watchedHistoryService.getAll(query, requireProfileId(profile)), {
		query: cursorListQuerySchema({ filters: WatchedHistoryFiltersSchema, sorting: WatchedHistorySortingSchema }),
		response: { ...ROUTE_ERRORS.AUTH, 200: "me.watchedHistory.paginated.schema" },
		...cached({ maxAge: 10, private: true }),
		detail: {
			description:
				"Retrieve filtered watched history for the active profile. Supports title search, title/library/type filters, completion and watched-at ranges, field projection and keyset pagination.",
		},
	})
	.post("/watched-history", async ({ body, profile }) => await watchedHistoryService.sync(body, requireProfileId(profile)), {
		body: "me.watchedHistory.sync.body",
		response: { ...ROUTE_ERRORS.AUTH, 200: "success.response" },
		detail: { description: "Log a watched history entry for the active profile." },
	})
	.get(
		"/watched-history/insights",
		async ({ query, profile }) => await watchedHistoryService.getInsights(query.range, requireProfileId(profile)),
		{
			query: t.Object({ range: InsightsRangeSchema }),
			response: { ...ROUTE_ERRORS.AUTH, 200: ProfileInsightsSchema },
			...cached({ maxAge: 30, private: true }),
			detail: { description: "Aggregate profile viewing activity insights." },
		},
	)
	.get(
		"/watched-history/wrapped",
		async ({ query, profile }) => {
			const targetYear = query.year ?? new Date().getFullYear();

			return await watchedHistoryService.getWrapped(targetYear, requireProfileId(profile));
		},
		{
			query: t.Object({ year: t.Optional(t.Numeric({ minimum: 2000, maximum: 2100 })) }),
			response: { ...ROUTE_ERRORS.AUTH, 200: WrappedInsightsSchema },
			...cached({ maxAge: 60, private: true }),
			detail: { description: "Get annual year-in-review summary for the active profile (ReelVault Wrapped)." },
		},
	)
	.get(
		"/watched-history/:metadataId/watched",
		async ({ params, profile }) => await watchedHistoryService.isWatched(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.watchedHistory.isWatched.response" },
			detail: { description: "Check if a metadata item has been watched." },
		},
	)
	.delete("/watched-history", async ({ profile }) => await watchedHistoryService.clear(requireProfileId(profile)), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "success.response" },
		detail: { description: "Clear all watched history for the active profile." },
	})

	// --- USER RATINGS ---
	.get("/ratings", async ({ query, profile }) => await userRatingsService.getRatings(query, requireProfileId(profile)), {
		query: listQuerySchema({ filters: UserRatingFiltersSchema, sorting: UserRatingSortingSchema }),
		response: { ...ROUTE_ERRORS.AUTH, 200: "me.userRatings.paginated.schema" },
		...cached({ maxAge: 10, private: true }),
		detail: { description: "List ratings; `ratingValue` is returned, filters and sort use the 0–2 `rating` bucket." },
	})
	.post("/ratings", async ({ body, profile }) => await userRatingsService.rate(body, requireProfileId(profile)), {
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
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "success.response" },
			detail: { description: "Remove a rating for the active profile." },
		},
	);
