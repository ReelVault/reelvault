import {
	AddPlaylistItemRequestSchema,
	ClearDefaultListResponseSchema,
	CreatePlaylistRequestSchema,
	DefaultListBulkBodySchema,
	DefaultListBulkResponseSchema,
	DefaultListMembershipSchema,
	MAX_PLAYLIST_ITEMS,
	MAX_PLAYLISTS_PER_PROFILE,
	type PlaylistItem,
	PlaylistItemSchema,
	PlaylistItemsQuerySchema,
	PlaylistItemsResponseSchema,
	PlaylistPageSchema,
	PlaylistSchema,
	ReorderPlaylistItemsRequestSchema,
	UpdatePlaylistRequestSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, PaginationQuerySchema, projectedResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { idParams } from "@/api/schemas/common/route-params.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { defaultListService } from "@/services/playlists/default-list.service";
import { playlistItemsService } from "@/services/playlists/playlist-items.service";
import { playlistsService } from "@/services/playlists/playlists.service";

export const playlistsRoutes = new Elysia({ prefix: "/me/playlists", tags: ["Playlists"] })
	.use(commonModel)
	.use(authMiddleware)
	.guard({ auth: true, profileRequired: true })
	// The system default list (`kind: "watchlist"`): registered before `/:playlistId` so `default` is never read as an id.
	.get("/default", async ({ profile }) => await defaultListService.get(requireProfileId(profile)), {
		response: { ...ROUTE_ERRORS.AUTH, 200: PlaylistSchema },
		detail: {
			operationId: "getDefaultPlaylist",
			summary: "Read the default list",
			description:
				'The active profile\'s system default list (`kind: "watchlist"`): always present, never deletable, and with `name: null` — render its label from the kind.',
		},
	})
	.get("/default/items", async ({ query, profile }) => await defaultListService.listItems(requireProfileId(profile), query), {
		query: PlaylistItemsQuerySchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: projectedResponseSchema(PlaylistItemsResponseSchema) },
		detail: {
			operationId: "listDefaultPlaylistItems",
			summary: "List the default list's items",
			description:
				"One page of the default list's items, with the same filters, cards and per-type totals as any playlist's items. `hiddenCount` counts the items the profile's rating ceiling keeps out of the list. `sortBy`/`sortOrder` pick the list's own order (default) or the save time.",
		},
	})
	.post("/default/items", async ({ body, profile }) => await defaultListService.add(requireProfileId(profile), body.metadataId), {
		rateLimit: routeLimit("default-list-add", 120),
		body: AddPlaylistItemRequestSchema,
		// Unsafe: Elysia's schema resolution collapses the SDK's map-built provider entity-type union to never.
		response: { ...ROUTE_ERRORS.VALIDATED, 200: t.Unsafe<PlaylistItem>(PlaylistItemSchema) },
		detail: {
			operationId: "addToDefaultPlaylist",
			summary: "Put a title on the default list",
			description:
				"Idempotent: putting a title that is already on the default list answers with its existing item. The default list has no item cap.",
		},
	})
	.delete(
		"/default/items/:metadataId",
		async ({ params, profile, set }) => {
			await defaultListService.remove(requireProfileId(profile), params.metadataId);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("default-list-remove", 120),
			params: idParams("metadataId"),
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 204: t.Null() },
			detail: {
				operationId: "removeFromDefaultPlaylist",
				summary: "Take a title off the default list",
				description:
					"Addresses the title by its metadata id, unlike `DELETE /me/playlists/:playlistId/items/:itemId`, which addresses a playlist item by its own id.",
			},
		},
	)
	.post(
		"/default/items/bulk-create",
		async ({ body, profile }) => await defaultListService.bulkAdd(requireProfileId(profile), body.metadataIds),
		{
			rateLimit: routeLimit("default-list-bulk-create", 30),
			body: DefaultListBulkBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: DefaultListBulkResponseSchema },
			detail: {
				operationId: "bulkAddToDefaultPlaylist",
				summary: "Put several titles on the default list",
				description:
					"An unknown or policy-hidden title rejects the whole request. Titles already on the list are skipped. The default list has no item cap.",
			},
		},
	)
	.post(
		"/default/items/bulk-delete",
		async ({ body, profile }) => await defaultListService.bulkRemove(requireProfileId(profile), body.metadataIds),
		{
			rateLimit: routeLimit("default-list-bulk-delete", 30),
			body: DefaultListBulkBodySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: DefaultListBulkResponseSchema },
			detail: {
				operationId: "bulkRemoveFromDefaultPlaylist",
				summary: "Take several titles off the default list",
				description: "Titles that are not on the list do not count as removed.",
			},
		},
	)
	.delete("/default/items", async ({ profile }) => await defaultListService.clear(requireProfileId(profile)), {
		rateLimit: routeLimit("default-list-clear", 10),
		response: { ...ROUTE_ERRORS.AUTH, 200: ClearDefaultListResponseSchema },
		detail: {
			operationId: "clearDefaultPlaylist",
			summary: "Empty the default list",
			description: "Removes every title from the active profile's default list; the list itself stays.",
		},
	})
	.get(
		"/default/items/:metadataId",
		async ({ params, profile }) => await defaultListService.isIn(requireProfileId(profile), params.metadataId),
		{
			params: idParams("metadataId"),
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: DefaultListMembershipSchema },
			detail: {
				operationId: "isInDefaultPlaylist",
				summary: "Check whether a title is on the default list",
				description: "Answers `{ inDefaultList }` for the active profile.",
			},
		},
	)
	.get("/", async ({ query, profile }) => await playlistsService.list(requireProfileId(profile), query), {
		query: PaginationQuerySchema({ maxLimit: MAX_PLAYLISTS_PER_PROFILE, defaultLimit: MAX_PLAYLISTS_PER_PROFILE }),
		response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: PlaylistPageSchema },
		detail: {
			operationId: "listMePlaylists",
			summary: "One page of the active profile's playlists, oldest first",
			description: "One page of the active profile's playlists, oldest first. Each playlist counts its items, hidden ones included.",
		},
	})
	.post("/", async ({ body, profile }) => await playlistsService.create(requireProfileId(profile), body), {
		rateLimit: routeLimit("playlist-create", 30),
		body: CreatePlaylistRequestSchema,
		response: { ...ROUTE_ERRORS.VALIDATED, 409: "error.response", 200: PlaylistSchema },
		detail: {
			operationId: "createMePlaylist",
			summary: "Create a custom playlist for the active profile",
			description: `Create a custom playlist for the active profile. A profile may own at most ${MAX_PLAYLISTS_PER_PROFILE} custom playlists; the system default list does not count against the limit.`,
		},
	})
	.get("/:playlistId", async ({ params, profile }) => await playlistsService.get(requireProfileId(profile), params.playlistId), {
		params: idParams("playlistId"),
		response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: PlaylistSchema },
		detail: {
			operationId: "getMePlaylist",
			summary: "Read one playlist",
			description: "One of the active profile's playlists with its item count. Another profile's playlist answers 404.",
		},
	})
	.patch(
		"/:playlistId",
		async ({ params, body, profile }) => await playlistsService.update(requireProfileId(profile), params.playlistId, body),
		{
			rateLimit: routeLimit("playlist-update", 60),
			params: idParams("playlistId"),
			body: UpdatePlaylistRequestSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: PlaylistSchema },
			detail: {
				operationId: "updateMePlaylist",
				summary: "Update a playlist",
				description:
					"Rename a custom playlist and/or toggle remove-after-watched on any list, the system default list included. The default list has no name to send.",
			},
		},
	)
	.delete(
		"/:playlistId",
		async ({ params, profile, set }) => {
			await playlistsService.remove(requireProfileId(profile), params.playlistId);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("playlist-delete", 30),
			params: idParams("playlistId"),
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteMePlaylist",
				summary: "Delete one of the active profile's playlists",
				description: "Delete one of the active profile's playlists. The titles it referred to stay in the library.",
			},
		},
	)
	.get(
		"/:playlistId/items",
		async ({ params, query, profile }) => await playlistItemsService.list(requireProfileId(profile), params.playlistId, query),
		{
			params: idParams("playlistId"),
			query: PlaylistItemsQuerySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: projectedResponseSchema(PlaylistItemsResponseSchema) },
			detail: {
				operationId: "listMePlaylistItems",
				summary: "One page of a playlist's items in playlist order",
				description:
					"One page of a playlist's items in playlist order, or in save-time order when `sortBy=addedAt` is asked for (`sortOrder` picks the direction). The catalog filters (`q`, `type`, `libraryIds`, `genreIds`, `yearFrom`/`yearTo`, `watched`) narrow the items; `counts` totals the filtered items per type and `hiddenCount` is how many items the profile's rating ceiling keeps out of the list. `include=metadata` adds each title's card (`fields` projects it, `include=metadata,state` adds the profile's watch state), so a client asks once instead of per title.",
			},
		},
	)
	.post(
		"/:playlistId/items",
		async ({ params, body, profile }) => await playlistItemsService.add(requireProfileId(profile), params.playlistId, body),
		{
			rateLimit: routeLimit("playlist-item-add", 120),
			params: idParams("playlistId"),
			body: AddPlaylistItemRequestSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 409: "error.response", 200: t.Unsafe<PlaylistItem>(PlaylistItemSchema) },
			detail: {
				operationId: "createMePlaylistItem",
				summary: "Add a movie or episode to a playlist",
				description: `Add a movie or episode to a playlist. A playlist holds at most ${MAX_PLAYLIST_ITEMS} items.`,
			},
		},
	)
	.delete(
		"/:playlistId/items/:itemId",
		async ({ params, profile, set }) => {
			await playlistItemsService.remove(requireProfileId(profile), params.playlistId, params.itemId);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("playlist-item-remove", 120),
			params: idParams("playlistId", "itemId"),
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteMePlaylistItem",
				summary: "Remove one item from a playlist",
				description: "Remove one item from a playlist. The title it referred to stays in the library.",
			},
		},
	)
	.put(
		"/:playlistId/items/order",
		async ({ params, body, profile, set }) => {
			await playlistItemsService.reorder(requireProfileId(profile), params.playlistId, body);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("playlist-items-reorder", 60),
			params: idParams("playlistId"),
			body: ReorderPlaylistItemsRequestSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "putMePlaylistItemsOrder",
				summary: "Save the new order of a playlist's items",
				description: "Save the new order of a playlist's items. Name every visible item once; hidden items keep their positions.",
			},
		},
	);
