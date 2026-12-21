import {
	BatchSmartPlayResponseSchema,
	ContinueWatchingResponseSchema,
	CreateWatchedHistorySchema,
	IncludeQuerySchema,
	InsightsRangeSchema,
	MeNavigationSchema,
	MePermissionsSchema,
	METADATA_PLAYBACK_PROGRESS_INCLUDES,
	MetadataPlaybackProgressItemSchema,
	PageResponseSchema,
	ProfileInsightsSchema,
	SessionResponseSchema,
	UpdateContinueWatchingStateSchema,
	UpdatePlaybackProgressSchema,
	WATCHED_HISTORY_INCLUDES,
	WatchedHistoryFiltersSchema,
	WatchedHistoryListItemSchema,
	WatchedHistorySortingSchema,
	WatchedHistoryWithRelationsSchema,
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
	projectedResponseSchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common/common.schema";
import { MediaFileIdParams, MetadataIdParams } from "@/api/schemas/common/route-params.schema";
import { continueWatchingQuerySchema } from "@/api/schemas/playback/continue-watching.schema";
import { SmartPlayWithSpecialsResponseSchema } from "@/api/schemas/playback/series-preferences.schema";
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
import { splitCommaList } from "@/utils/array/array.utils";

/** 500 comma-joined ids of at most 36 characters each, plus separators. */
const BATCH_IDS_QUERY_MAX_LENGTH = 20_000;

/** The `include` values the watched-history list accepts; every relation is off by default. */
const WATCHED_HISTORY_INCLUDE_NAMES: ReadonlySet<string> = new Set(WATCHED_HISTORY_INCLUDES);

/** The `include` values the playback-progress read accepts; every relation is off by default. */
const PLAYBACK_PROGRESS_INCLUDE_NAMES: ReadonlySet<string> = new Set(METADATA_PLAYBACK_PROGRESS_INCLUDES);

function prunePlaybackProgress<T extends object>(progress: T, includes: ReadonlySet<string>): T {
	const base = { ...progress };
	for (const relation of METADATA_PLAYBACK_PROGRESS_INCLUDES) {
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

		"me.playback-suggestions.batch.response": BatchSmartPlayResponseSchema,
		"me.playback-suggestions.response": SmartPlayWithSpecialsResponseSchema,

		"me.watchedHistory.schema": WatchedHistoryWithRelationsSchema,
		// Field projections omit properties at any depth, so the list item is deep-partial.
		"me.watchedHistory.paginated.schema": PageResponseSchema(projectedResponseSchema(WatchedHistoryListItemSchema)),
		"me.watchedHistory.sync.body": CreateWatchedHistorySchema,
	})
	// The profile picker calls `GET /me` before a profile is selected, so this
	// route requires a session but not a profile. Every route below the second
	// guard does require one.
	.guard({ auth: true })
	.get("/", async ({ session, user, profile }) => await authService.getMe(session, user, profile), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "me.session.response" },
		detail: {
			operationId: "getMe",
			summary: "Returns information about current user, session, and active profile (null before a profile is selected)",
			description: "Returns information about current user, session, and active profile (null before a profile is selected).",
		},
	})
	.get(
		"/permissions",
		async ({ user, profile, profileLocked, apiKey }) =>
			await serverStateService.getMePermissions(requireUser(user), profile, profileLocked, apiKey?.scope),
		{
			response: { ...ROUTE_ERRORS.AUTH, 200: MePermissionsSchema },
			detail: {
				operationId: "getMePermissions",
				summary: "Read the caller's permissions",
				description:
					"Requires a session, not a profile. Returns the permission ids the server enforces for the active profile (a switch-locked or restricted profile gets fewer), the server capability flags and `profileSelectionRequired`.",
			},
		},
	)
	.get(
		"/navigation",
		async ({ user, profile, profileLocked, apiKey }) =>
			await serverStateService.getMeNavigation(requireUser(user), profile, profileLocked, apiKey?.scope),
		{
			response: { ...ROUTE_ERRORS.AUTH, 200: MeNavigationSchema },
			detail: {
				operationId: "getMeNavigation",
				summary: "Read the pages the caller may open",
				description:
					"Requires a session, not a profile. Returns the admin and user page ids, the pages hidden by the profile policy and the plugin pages.",
			},
		},
	)
	.guard({ auth: true, profileRequired: true })

	// --- PLAYBACK & CONTINUE WATCHING ---
	.get(
		"/continue-watching",
		async ({ query, profile }) => await continueWatchingForProfile(requireProfileId(profile), query.limit, query),
		{
			query: continueWatchingQuerySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: ContinueWatchingResponseSchema },
			...cached({ maxAge: 10, private: true }),
			detail: {
				operationId: "getMeContinueWatching",
				summary: "Retrieve items to continue watching for the active profile",
				description:
					"Retrieve items to continue watching for the active profile. `sortBy` accepts lastWatched (default), title, addedAt or pinned; `sortOrder` accepts asc or desc. Pinned titles are always listed first and carry `pinned: true`. `includeDismissed=true` adds paused titles with their `dismissedAt` stamp.",
			},
		},
	)
	.patch(
		"/continue-watching/:metadataId",
		async ({ params, body, profile, set }) => {
			await playbackProgressService.updateContinueWatchingState(params.metadataId, body, requireProfileId(profile));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("continue-watching-state", 60),
			params: MetadataIdParams,
			body: UpdateContinueWatchingStateSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "patchMeContinueWatching",
				summary: "Update a title's Continue Watching state for the active profile",
				description:
					"Hide (`dismissed: true`) or restore (`dismissed: false`) a title in Continue Watching, or set its pin (`pinned`); at least one field is required. Resume positions are kept and playing the title again brings a hidden title back. A title that does not exist answers 404, except a patch that only removes the pin (`{ pinned: false }` alone), which answers 204 and clears the stored pin.",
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
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "putMeContinueWatchingPin",
				summary: "Pin a title to the top of Continue Watching for the active profile",
				description: "Pin a title to the top of Continue Watching for the active profile. A title that does not exist answers 404.",
			},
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
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 204: t.Null() },
			detail: {
				operationId: "deleteMeContinueWatchingPin",
				summary: "Remove a title from the active profile's Continue Watching pins",
				description:
					"Remove a title from the active profile's Continue Watching pins. Idempotent: removing a pin that is not stored, including for a title that no longer exists, answers 204 and clears any stored pin.",
			},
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
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteMeContinueWatching",
				summary: "Remove a title from Continue Watching",
				description:
					"Remove a title from Continue Watching. Resume positions are kept; the title returns once it is played again. A title that does not exist answers 404.",
			},
		},
	)
	.get(
		"/playback-progress",
		async ({ query, profile }) => {
			const includes = parseMetadataIncludes(query.include, PLAYBACK_PROGRESS_INCLUDE_NAMES);
			const progress = await playbackProgressService.getPlaybackProgress(query.metadataId, requireProfileId(profile), query, includes);

			return prunePlaybackProgress(progress, includes);
		},
		{
			query: t.Composite([
				FieldsSchema,
				IncludeQuerySchema,
				t.Object({ metadataId: t.String({ minLength: 1, maxLength: 128, description: "Title to read the progress of." }) }),
			]),
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: projectedResponseSchema(MetadataPlaybackProgressItemSchema) },
			...cached({ maxAge: 10, private: true }),
			detail: {
				operationId: "listMePlaybackProgress",
				summary: "Retrieve playback progress for a specific title",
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
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "putMePlaybackProgress",
				summary: "Update playback progress position for a media file",
				description: "Update playback progress position for a media file.",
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
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			query: t.Object({ scope: t.Optional(WatchStateScopeSchema) }),
			detail: {
				operationId: "deleteMePlaybackProgress",
				summary: "Reset playback progress",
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
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: "me.playback-suggestions.batch.response" },
			...cached({ maxAge: 10, private: true }),
			detail: {
				operationId: "listMePlaybackSuggestions",
				summary: "Batch smart-play suggestions for card grids (up to 500 ids; more is a 400, never a silent cut)",
				description: "Batch smart-play suggestions for card grids (up to 500 ids; more is a 400, never a silent cut).",
			},
		},
	)
	.get(
		"/playback-suggestions/:metadataId",
		async ({ params, profile }) => await playbackProgressService.getSmartPlay(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: "me.playback-suggestions.response" },
			...cached({ maxAge: 10, private: true }),
			detail: {
				operationId: "getMePlaybackSuggestion",
				summary: "Get smart play / next episode playback suggestion and the title's specials count",
				description: "Get smart play / next episode playback suggestion and the title's specials count.",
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
				operationId: "getMeWatchedHistoryExport",
				summary: "Export the active profile's watched history",
				description:
					"Stream the active profile's watch history as CSV (default) or JSON, newest first. Optional ISO `from`/`to` bounds are inclusive. Completion events already present in watched history are not repeated.",
			},
		},
	)
	.get(
		"/watched-history",
		async ({ query, profile }) => {
			const includes = parseMetadataIncludes(query.include, WATCHED_HISTORY_INCLUDE_NAMES);

			return await watchedHistoryService.getAll(query, requireProfileId(profile), includes);
		},
		{
			query: t.Composite([
				cursorListQuerySchema({ filters: WatchedHistoryFiltersSchema, sorting: WatchedHistorySortingSchema }),
				IncludeQuerySchema,
			]),
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: "me.watchedHistory.paginated.schema" },
			...cached({ maxAge: 10, private: true }),
			detail: {
				operationId: "getMeWatchedHistory",
				summary: "Retrieve filtered watched history for the active profile",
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
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 204: t.Null() },
			detail: {
				operationId: "createMeWatchedHistory",
				summary: "Log a watched history entry for the active profile",
				description: "Log a watched history entry for the active profile.",
			},
		},
	)
	.get("/insights", async ({ query, profile }) => await watchedHistoryService.getInsights(query.range, requireProfileId(profile)), {
		query: t.Object({ range: InsightsRangeSchema }),
		response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: ProfileInsightsSchema },
		...cached({ maxAge: 30, private: true }),
		detail: {
			operationId: "listMeInsights",
			summary: "Aggregate profile viewing activity insights",
			description: "Aggregate profile viewing activity insights.",
		},
	})
	.get(
		"/wrapped",
		async ({ query, profile }) => {
			const targetYear = query.year ?? new Date().getFullYear();

			return await watchedHistoryService.getWrapped(targetYear, requireProfileId(profile));
		},
		{
			query: t.Object({ year: t.Optional(t.Numeric({ minimum: 2000, maximum: 2100 })) }),
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: WrappedInsightsSchema },
			...cached({ maxAge: 60, private: true }),
			detail: {
				operationId: "getMeWrapped",
				summary: "Get annual year-in-review summary for the active profile (ReelVault Wrapped)",
				description: "Get annual year-in-review summary for the active profile (ReelVault Wrapped).",
			},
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
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteMeWatchedHistoryEntry",
				summary: "Remove one of the active profile's own viewing rows",
				description: "Remove one of the active profile's own viewing rows.",
			},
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
			detail: {
				operationId: "deleteMeWatchedHistory",
				summary: "Clear all watched history for the active profile",
				description: "Clear all watched history for the active profile.",
			},
		},
	);
