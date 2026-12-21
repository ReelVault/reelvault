import { expect, test } from "bun:test";

import { classifyPlaylistItem, type PlaylistVisibilityPolicy } from "./playlist-visibility.utils";

/** A Kids-style ceiling: G and PG only, unrated titles excluded. */
const UP_TO_PG: PlaylistVisibilityPolicy = { allowedRatings: new Set(["G", "PG"]), includeUnrated: false };
const UNRESTRICTED: PlaylistVisibilityPolicy = { allowedRatings: null, includeUnrated: true };

test("hides a playable title whose rating the profile's ceiling keeps out", () => {
	expect(classifyPlaylistItem({ id: "movie-r", contentRating: "R", playable: true }, UP_TO_PG)).toBe("hidden");
});

test("hides a title the ceiling keeps out even when no enabled file plays it", () => {
	expect(classifyPlaylistItem({ id: "movie-r", contentRating: "R", playable: false }, UP_TO_PG)).toBe("hidden");
});

test("lists an allowed title with an enabled file as playable", () => {
	expect(classifyPlaylistItem({ id: "movie-g", contentRating: "G", playable: true }, UP_TO_PG)).toBe("playable");
});

test("lists an allowed title with no enabled file as unavailable", () => {
	expect(classifyPlaylistItem({ id: "movie-g", contentRating: "G", playable: false }, UP_TO_PG)).toBe("unavailable");
});

test("lists a title that is gone from the catalog as unavailable, not hidden", () => {
	expect(classifyPlaylistItem(undefined, UP_TO_PG)).toBe("unavailable");
});

test("hides an unrated title when the policy excludes unrated titles", () => {
	expect(classifyPlaylistItem({ id: "movie-u", contentRating: null, playable: true }, UP_TO_PG)).toBe("hidden");
});

test("keeps an unrated title listed when the policy includes unrated titles", () => {
	expect(classifyPlaylistItem({ id: "movie-u", contentRating: null, playable: true }, UNRESTRICTED)).toBe("playable");
});

test("an unrestricted profile never hides a title", () => {
	expect(classifyPlaylistItem({ id: "movie-r", contentRating: "R", playable: true }, UNRESTRICTED)).toBe("playable");
});
