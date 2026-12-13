import {
	BatchSmartPlayResponseSchema,
	ContinueWatchingResponseSchema,
	CreateWatchedHistorySchema,
	IncludeQuerySchema,
	InsightsRangeSchema,
	MeNavigationSchema,
	MePermissionsSchema,
	MetadataPlaybackProgressItemSchema,
	PaginatedResponseSchema,
	ProfileInsightsSchema,
	ProjectedResponseSchema,
	SessionResponseSchema,
	StreamPrefsSchema,
	UpdatePlaybackProgressSchema,
	WatchedHistoryFiltersSchema,
	WatchedHistoryListItemSchema,
	WatchedHistorySortingSchema,
	WatchedHistoryWithRelationsSchema,
	WatchlistBulkBodySchema,
	WatchlistBulkResponseSchema,
	WatchlistClearResponseSchema,
	WatchlistFiltersSchema,
	WatchlistSchema,
	WatchlistSortingSchema,
	WatchStateScopeSchema,
	WrappedInsightsSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import {
	BinaryResponseSchema,
	commonModel,
	cursorListQuerySchema,
	FieldsSchema,
	PaginationSchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common/common.schema";
import { MediaFileIdParams, MetadataIdParams } from "@/api/schemas/common/route-params.schema";
import { continueWatchingQuerySchema } from "@/api/schemas/playback/continue-watching.schema";
import { SmartPlayWithSpecialsResponseSchema } from "@/api/schemas/playback/series-preferences.schema";
import { hydratedWatchlistPaginatedSchema, watchlistPaginatedSchema, watchlistResponseSchema } from "@/api/schemas/users/watchlist.schema";
import { assertRouteMediaAccess, requireProfileId, requireUser } from "@/api/utils/access-context.utils";
import { actorContext } from "@/api/utils/audit-context.utils";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { authService } from "@/services/auth/auth.service";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";
import { serverStateService } from "@/services/server/server-state.service";
import { continueWatchingForProfile } from "@/services/users/discover/discover-random.service";
import { historyExportService } from "@/services/users/history/history-export.service";
import { titleHistoryService } from "@/services/users/history/title-history.service";
import { watchedHistoryService } from "@/services/users/history/watched-history.service";
import { watchlistService } from "@/services/users/watchlist/watchlist.service";
import { splitCommaList } from "@/utils/array/array.utils";

/** 500 comma-joined ids of at most 36 characters each, plus separators. */
const BATCH_IDS_QUERY_MAX_LENGTH = 20_000;

/** The `include` values the watched-history list accepts; every relation is off by default. */
const WATCHED_HISTORY_INCLUDE_NAMES: ReadonlySet<string> = new Set(["metadata", "episode", "season", "backdrop"]);

/** Relation keys dropped from each row unless the matching include was asked for. */
const WATCHED_HISTORY_RELATIONS = ["metadata", "episode", "season", "backdrop"] as const;

function pruneWatchedHistoryRow<T extends object>(row: T, includes: ReadonlySet<string>): T {
	const base = { ...row };
	for (const relation of WATCHED_HISTORY_RELATIONS) {
		if (!includes.has(relation)) Reflect.deleteProperty(base, relation);
	}

	return base;
}

/** The `include` values the playback-progress read accepts; every relation is off by default. */
const PLAYBACK_PROGRESS_INCLUDE_NAMES: ReadonlySet<string> = new Set(["fileProgress", "episodes"]);

/** Relation keys dropped from the aggregate unless the matching include was asked for. */
const PLAYBACK_PROGRESS_RELATIONS = ["fileProgress", "episodes"] as const;

function prunePlaybackProgress<T extends object>(progress: T, includes: ReadonlySet<string>): T {
	const base = { ...progress };
	for (const relation of PLAYBACK_PROGRESS_RELATIONS) {
		if (!includes.has(relation)) Reflect.deleteProperty(base, relation);
	}

	return base;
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
		"me.watchlist.bulk.body": WatchlistBulkBodySchema,
		"me.watchlist.bulk.response": WatchlistBulkResponseSchema,
		"me.watchlist.clear.response": WatchlistClearResponseSchema,
		"me.watchlist.status.response": t.Object({ inWatchlist: t.Boolean() }),

		"me.watchedHistory.schema": WatchedHistoryWithRelationsSchema,
		// Field projections omit properties at any depth, so the list item is deep-partial.
		"me.watchedHistory.paginated.schema": PaginatedResponseSchema(ProjectedResponseSchema(WatchedHistoryListItemSchema)),
		"me.watchedHistory.sync.body": CreateWatchedHistorySchema,
	})
	// The profile picker calls `GET /me` before a profile is selected, so this
	// route requires a session but not a profile. Every route below the second
	// guard does require one.
	.guard({ auth: true })
	.get("/", async ({ session, user, profile }) => await authService.getMe(session, user, profile), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "me.session.response" },
		detail: { description: "Returns information about current user, session, and active profile (null before a profile is selected)." },
	})
	.get("/permissions", async ({ user, profile }) => await serverStateService.getMePermissions(requireUser(user), profile), {
		response: { ...ROUTE_ERRORS.AUTH, 200: MePermissionsSchema },
		detail: {
			operationId: "getMePermissions",
			summary: "Read the caller's permissions",
			description:
				"Requires a session, not a profile. Returns the permission ids the server enforces for the active profile (a switch-locked or restricted profile gets fewer), the server capability flags and `profileSelectionRequired`.",
		},
	})
	.get("/navigation", async ({ user, profile }) => await serverStateService.getMeNavigation(requireUser(user), profile), {
		response: { ...ROUTE_ERRORS.AUTH, 200: MeNavigationSchema },
		detail: {
			operationId: "getMeNavigation",
			summary: "Read the pages the caller may open",
			description:
				"Requires a session, not a profile. Returns the admin and user page ids, the pages hidden by the profile policy and the plugin pages.",
		},
	})
	.guard({ auth: true, profileRequired: true })

	// --- PLAYBACK & CONTINUE WATCHING ---
	.get(
		"/continue-watching",
		async ({ query, profile }) => await continueWatchingForProfile(requireProfileId(profile), query.limit, query),
		{
			query: continueWatchingQuerySchema,
			response: { ...ROUTE_ERRORS.AUTH, 200: ContinueWatchingResponseSchema },
			...cached({ maxAge: 10, private: true }),
			detail: {
				description:
					"Retrieve items to continue watching for the active profile. `sortBy` accepts lastWatched (default), title, addedAt or pinned; `sortOrder` accepts asc or desc. Pinned titles are always listed first and carry `pinned: true`. `includeDismissed=true` adds paused titles with their `dismissedAt` stamp.",
			},
		},
	)
	.put(
		"/continue-watching/:metadataId/pin",
		async ({ params, profile, set }) => {
			await playbackProgressService.setContinueWatchingPin(params.metadataId, true, requireProfileId(profile));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("continue-watching-pin", 60),
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 204: t.Null() },
			detail: { description: "Pin a title to the top of Continue Watching for the active profile." },
		},
	)
	.delete(
		"/continue-watching/:metadataId/pin",
		async ({ params, profile, set }) => {
			await playbackProgressService.setContinueWatchingPin(params.metadataId, false, requireProfileId(profile));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("continue-watching-unpin", 60),
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 204: t.Null() },
			detail: { description: "Remove a title from the active profile's Continue Watching pins." },
		},
	)
	.delete(
		"/continue-watching/:metadataId",
		async ({ params, profile, set }) => {
			await playbackProgressService.dismissContinueWatching(params.metadataId, requireProfileId(profile));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("continue-watching-hide", 60),
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 204: t.Null() },
			detail: {
				description: "Remove a title from Continue Watching. Resume positions are kept; the title returns once it is played again.",
			},
		},
	)
	.get(
		"/playback-progress",
		async ({ query, profile }) => {
			const includes = parseMetadataIncludes(query.include, PLAYBACK_PROGRESS_INCLUDE_NAMES);
			const progress = await playbackProgressService.getPlaybackProgress(query.metadataId, requireProfileId(profile), query);

			return prunePlaybackProgress(progress, includes);
		},
		{
			query: t.Composite([
				FieldsSchema,
				IncludeQuerySchema,
				t.Object({ metadataId: t.String({ minLength: 1, maxLength: 128, description: "Title to read the progress of." }) }),
			]),
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: ProjectedResponseSchema(MetadataPlaybackProgressItemSchema) },
			...cached({ maxAge: 10, private: true }),
			detail: {
				description:
					"Retrieve playback progress for a specific title. The status and counts are answered by default; `include` adds only its own fragment: `fileProgress` or `episodes`. An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
	.put(
		"/playback-progress/:mediaFileId",
		async ({ params, body, user, profile, set }) => {
			// awaits: sequential — the access check must pass before progress is saved
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);
			await playbackProgressService.updatePlaybackProgress(params.mediaFileId, body, requireProfileId(profile));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("playback-progress-save", 120),
			params: MediaFileIdParams,
			body: UpdatePlaybackProgressSchema,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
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
		"/playback-progress/:mediaFileId",
		async ({ params, query, user, profile, set }) => {
			// awaits: sequential — the access check must pass before progress is reset
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);
			await playbackProgressService.resetPlaybackProgress(params.mediaFileId, requireProfileId(profile), query.scope);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("playback-progress-clear", 60),
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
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
			return await playbackProgressService.getSmartPlayBatch(splitCommaList(query.metadataIds), requireProfileId(profile));
		},
		{
			query: t.Object({ metadataIds: t.String({ maxLength: BATCH_IDS_QUERY_MAX_LENGTH }) }),
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.playback-suggestions.batch.response" },
			...cached({ maxAge: 10, private: true }),
			detail: {
				description: "Batch smart-play suggestions + watchlist flags for card grids (up to 500 ids; more is a 400, never a silent cut).",
			},
		},
	)
	.get(
		"/playback-suggestions/:metadataId",
		async ({ params, profile }) => await playbackProgressService.getSmartPlay(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "me.playback-suggestions.response" },
			...cached({ maxAge: 10, private: true }),
			detail: { description: "Get smart play / next episode playback suggestion and the title's specials count." },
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
				"Retrieve watchlist items for the active profile. With hydrate=true every item embeds its metadata card (single-request hydration); in hydrate mode `fields` projects the embedded metadata card while the watchlist row stays complete. Every page also carries `counts` — the movie and TV-show totals of the filtered list, unaffected by the `type` filter and pagination.",
		},
	})
	.put(
		"/watchlist/:metadataId",
		async ({ params, profile, set }) => {
			await watchlistService.add(params.metadataId, requireProfileId(profile));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("watchlist-add", 120),
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 204: t.Null() },
			detail: {
				operationId: "addToWatchlist",
				summary: "Put a title on the watchlist",
				description: "Idempotent: putting a title that is already on the watchlist changes nothing. Requires an active profile.",
			},
		},
	)
	.delete("/watchlist", async ({ profile }) => await watchlistService.clear(requireProfileId(profile)), {
		rateLimit: routeLimit("watchlist-clear", 10),
		response: { ...ROUTE_ERRORS.AUTH, 200: "me.watchlist.clear.response" },
		detail: { description: "Remove every title from the watchlist of the active profile." },
	})
	.delete(
		"/watchlist/:metadataId",
		async ({ params, profile, set }) => {
			await watchlistService.remove(params.metadataId, requireProfileId(profile));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("watchlist-remove", 120),
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 204: t.Null() },
			detail: { description: "Remove a title from the watchlist." },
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
	.post(
		"/watchlist/bulk-create",
		async ({ body, profile }) => await watchlistService.bulkUpdate({ add: body.metadataIds }, requireProfileId(profile)),
		{
			rateLimit: routeLimit("watchlist-bulk-create", 30),
			body: "me.watchlist.bulk.body",
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "me.watchlist.bulk.response" },
			detail: {
				operationId: "bulkAddToWatchlist",
				summary: "Put several titles on the watchlist",
				description: "Puts up to 500 titles on the active profile's watchlist. Unknown or hidden titles reject the whole request.",
			},
		},
	)
	.post(
		"/watchlist/bulk-delete",
		async ({ body, profile }) => await watchlistService.bulkUpdate({ remove: body.metadataIds }, requireProfileId(profile)),
		{
			rateLimit: routeLimit("watchlist-bulk-delete", 30),
			body: "me.watchlist.bulk.body",
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "me.watchlist.bulk.response" },
			detail: {
				operationId: "bulkRemoveFromWatchlist",
				summary: "Take several titles off the watchlist",
				description: "Removes up to 500 titles from the active profile's watchlist.",
			},
		},
	)

	// --- WATCHED HISTORY ---
	.get(
		"/watched-history/export",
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
	.get(
		"/watched-history",
		async ({ query, profile }) => {
			const includes = parseMetadataIncludes(query.include, WATCHED_HISTORY_INCLUDE_NAMES);
			const page = await watchedHistoryService.getAll(query, requireProfileId(profile));

			return { ...page, data: page.data.map((row) => pruneWatchedHistoryRow(row, includes)) };
		},
		{
			query: t.Composite([
				cursorListQuerySchema({ filters: WatchedHistoryFiltersSchema, sorting: WatchedHistorySortingSchema }),
				IncludeQuerySchema,
			]),
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.watchedHistory.paginated.schema" },
			...cached({ maxAge: 10, private: true }),
			detail: {
				description:
					"Retrieve filtered watched history for the active profile. Each row is the history core row by default; `include` adds only its own fragment: `metadata`, `episode`, `season` or `backdrop`. An unknown include value answers 400 `validation.invalid_include`. Supports title search, title/library/type filters, completion and watched-at ranges, field projection and keyset pagination.",
			},
		},
	)
	.post(
		"/watched-history",
		async ({ body, profile, set }) => {
			await watchedHistoryService.sync(body, requireProfileId(profile));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("watched-history-sync", 30),
			body: "me.watchedHistory.sync.body",
			response: { ...ROUTE_ERRORS.AUTH, 204: t.Null() },
			detail: { description: "Log a watched history entry for the active profile." },
		},
	)
	.get("/insights", async ({ query, profile }) => await watchedHistoryService.getInsights(query.range, requireProfileId(profile)), {
		query: t.Object({ range: InsightsRangeSchema }),
		response: { ...ROUTE_ERRORS.AUTH, 200: ProfileInsightsSchema },
		...cached({ maxAge: 30, private: true }),
		detail: { description: "Aggregate profile viewing activity insights." },
	})
	.get(
		"/wrapped",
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
	.delete(
		"/watched-history/:historyId",
		async ({ params, profile, user, request, set }) => {
			await titleHistoryService.removeViewing(params.historyId, requireProfileId(profile), actorContext({ user, request }));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("watched-history-delete", 30),
			params: t.Object({ historyId: t.String({ minLength: 1, maxLength: 128 }) }),
			response: { ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: { description: "Remove one of the active profile's own viewing rows." },
		},
	)
	.delete(
		"/watched-history",
		async ({ profile, set }) => {
			await watchedHistoryService.clear(requireProfileId(profile));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("watched-history-clear", 10),
			response: { ...ROUTE_ERRORS.AUTH, 204: t.Null() },
			detail: { description: "Clear all watched history for the active profile." },
		},
	);
