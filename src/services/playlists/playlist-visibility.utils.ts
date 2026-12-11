import type { PlaylistTitle } from "@/repositories/playlists/playlist-titles.reader";
import type { ResolvedProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { isRatingAllowed } from "@/services/users/ratings/content-rating.service";

/** How one item looks to one profile. `hidden` items leave the list and are only counted. */
export type PlaylistItemVisibility = "playable" | "unavailable" | "hidden";

export type PlaylistVisibilityPolicy = Pick<ResolvedProfilePolicy, "allowedRatings" | "includeUnrated">;

/**
 * Decides what a profile sees for one playlist item.
 *
 * - A title that is gone from the catalog is `unavailable`. Its rating is unknown, so it cannot be hidden, and it
 *   stays in the list so a rescanned library does not silently shorten the playlist.
 * - A title the profile's rating ceiling keeps out is `hidden`, with or without a playable file.
 * - An allowed title with no enabled media file is `unavailable` and stays listed.
 */
export function classifyPlaylistItem(title: PlaylistTitle | undefined, policy: PlaylistVisibilityPolicy): PlaylistItemVisibility {
	if (!title) return "unavailable";
	if (!isRatingAllowed(title.contentRating, policy)) return "hidden";

	return title.playable ? "playable" : "unavailable";
}
