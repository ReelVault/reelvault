import {
	AddPlaylistItemRequestSchema,
	CreatePlaylistRequestSchema,
	MAX_PLAYLIST_ITEMS,
	MAX_PLAYLISTS_PER_PROFILE,
	PlaylistItemSchema,
	PlaylistItemsQuerySchema,
	PlaylistItemsResponseSchema,
	PlaylistPageSchema,
	PlaylistSchema,
	RenamePlaylistRequestSchema,
	ReorderPlaylistItemsRequestSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, PaginationQuerySchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { idParams } from "@/api/schemas/common/route-params.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { playlistItemsService } from "@/services/playlists/playlist-items.service";
import { playlistsService } from "@/services/playlists/playlists.service";

export const playlistsRoutes = new Elysia({ prefix: "/me/playlists", tags: ["Playlists"] })
	.use(commonModel)
	.use(authMiddleware)
	.guard({ auth: true, profileRequired: true })
	.get("/", async ({ query, profile }) => await playlistsService.list(requireProfileId(profile), query), {
		query: PaginationQuerySchema({ maxLimit: MAX_PLAYLISTS_PER_PROFILE, defaultLimit: MAX_PLAYLISTS_PER_PROFILE }),
		response: { ...ROUTE_ERRORS.AUTH, 200: PlaylistPageSchema },
		detail: {
			description: "One page of the active profile's playlists, oldest first. Each playlist counts its items, hidden ones included.",
		},
	})
	.post("/", async ({ body, profile }) => await playlistsService.create(requireProfileId(profile), body), {
		rateLimit: routeLimit("playlist-create", 30),
		body: CreatePlaylistRequestSchema,
		response: { ...ROUTE_ERRORS.VALIDATED, 409: "error.response", 200: PlaylistSchema },
		detail: { description: `Create a playlist for the active profile. A profile may own at most ${MAX_PLAYLISTS_PER_PROFILE} playlists.` },
	})
	.get("/:playlistId", async ({ params, profile }) => await playlistsService.get(requireProfileId(profile), params.playlistId), {
		params: idParams("playlistId"),
		response: { ...ROUTE_ERRORS.NOT_FOUND, 200: PlaylistSchema },
		detail: {
			operationId: "getMePlaylist",
			summary: "Read one playlist",
			description: "One of the active profile's playlists with its item count. Another profile's playlist answers 404.",
		},
	})
	.patch(
		"/:playlistId",
		async ({ params, body, profile }) => await playlistsService.rename(requireProfileId(profile), params.playlistId, body),
		{
			rateLimit: routeLimit("playlist-update", 60),
			params: idParams("playlistId"),
			body: RenamePlaylistRequestSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: PlaylistSchema },
			detail: { description: "Rename one of the active profile's playlists." },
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
			response: { ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: { description: "Delete one of the active profile's playlists. The titles it referred to stay in the library." },
		},
	)
	.get(
		"/:playlistId/items",
		async ({ params, query, profile }) => await playlistItemsService.list(requireProfileId(profile), params.playlistId, query),
		{
			params: idParams("playlistId"),
			query: PlaylistItemsQuerySchema,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: PlaylistItemsResponseSchema },
			detail: {
				description:
					"One page of a playlist's items in playlist order. hiddenCount is how many items the profile's rating ceiling keeps out of the list. `include=metadata` adds each title's card (`fields` projects it, `include=metadata,state` adds the profile's watch state), so a client asks once instead of per title.",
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
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 409: "error.response", 200: PlaylistItemSchema },
			detail: { description: `Add a movie or episode to a playlist. A playlist holds at most ${MAX_PLAYLIST_ITEMS} items.` },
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
			response: { ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: { description: "Remove one item from a playlist. The title it referred to stays in the library." },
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
				description: "Save the new order of a playlist's items. Name every visible item once; hidden items keep their positions.",
			},
		},
	);
