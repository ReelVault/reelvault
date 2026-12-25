import { expect, test } from "bun:test";

import type { Permission } from "@reelvault/sdk/common";

import {
	collectionActions,
	libraryActions,
	mediaFileActions,
	metadataActions,
	metadataActionsFromCounts,
	toResourceActionContext,
} from "./resource-actions.service";

const ADMIN_PERMISSIONS: Permission[] = [
	"admin.access",
	"library.manage",
	"metadata.edit",
	"metadata.delete",
	"metadata.refresh",
	"media.manage",
	"user.manage",
	"plugin.manage",
	"server.update",
	"settings.manage",
	"audit.read",
	"download.manage",
	"playback.play",
	"playlists.manage.own",
];
const USER_PERMISSIONS: Permission[] = ["playback.play", "playlists.manage.own"];
const CAPABILITIES = { trickplay: false, downloads: true, cast: false, discovery: false };
const DOWNLOADS_DISABLED = { trickplay: false, downloads: false, cast: false, discovery: false };
const PLAYABLE_FILES = [{ isEnabled: true }];
const PERMISSION_DENIED = { allowed: false, code: "permission.denied" } as const;
const ALLOWED_MANAGEMENT = {
	edit: { allowed: true },
	delete: { allowed: true },
	refresh: { allowed: true },
	identify: { allowed: true },
	manage: { allowed: true },
} as const;
const DENIED_MANAGEMENT = {
	edit: PERMISSION_DENIED,
	delete: PERMISSION_DENIED,
	refresh: PERMISSION_DENIED,
	identify: PERMISSION_DENIED,
	manage: PERMISSION_DENIED,
} as const;
const ALLOWED_PLAY_AND_DOWNLOAD = { play: { allowed: true }, download: { allowed: true } } as const;

interface MetadataOptions {
	hasProfile?: boolean;
	blockPlayback?: boolean;
	blockDownloads?: boolean;
	capabilities?: typeof CAPABILITIES;
}

function baseContext(permissions: Permission[], options: MetadataOptions = {}) {
	return {
		permissions,
		capabilities: options.capabilities ?? CAPABILITIES,
		hasProfile: options.hasProfile ?? true,
		blockPlayback: options.blockPlayback ?? false,
		blockDownloads: options.blockDownloads ?? false,
	};
}

function metadataContext(permissions: Permission[], mediaFiles: Array<{ isEnabled: boolean }>, options: MetadataOptions = {}) {
	return { ...baseContext(permissions, options), mediaFiles };
}

function countsContext(
	permissions: Permission[],
	mediaFileCounts: { fileCount: number; enabledCount: number },
	options: MetadataOptions = {},
) {
	return { ...baseContext(permissions, options), mediaFileCounts };
}

test("derives action inputs from the session role, profile and live capabilities", () => {
	expect(toResourceActionContext({ role: "user" }, { id: "profile-1" }, CAPABILITIES)).toEqual({
		permissions: USER_PERMISSIONS,
		capabilities: { trickplay: false, downloads: true, cast: false, discovery: false },
		hasProfile: true,
		blockPlayback: false,
		blockDownloads: false,
	});
});

test("reports no selected profile as a session fact", () => {
	expect(toResourceActionContext({ role: "admin" }, null, CAPABILITIES)).toEqual({
		permissions: ADMIN_PERMISSIONS,
		capabilities: { trickplay: false, downloads: true, cast: false, discovery: false },
		hasProfile: false,
		blockPlayback: false,
		blockDownloads: false,
	});
});

test("an administrator using a read-only API key gets no catalog management actions", () => {
	const context = toResourceActionContext({ role: "admin" }, { id: "profile-1" }, CAPABILITIES, undefined, "read_only");

	expect(metadataActions({ ...context, mediaFiles: PLAYABLE_FILES })).toEqual({
		...ALLOWED_PLAY_AND_DOWNLOAD,
		...DENIED_MANAGEMENT,
	});
});

test("offers an admin every title action when a profile and a playable file are present", () => {
	expect(metadataActions(metadataContext(ADMIN_PERMISSIONS, PLAYABLE_FILES))).toEqual({
		...ALLOWED_PLAY_AND_DOWNLOAD,
		...ALLOWED_MANAGEMENT,
	});
});

test("offers a regular user playback and download but denies catalog management", () => {
	expect(metadataActions(metadataContext(USER_PERMISSIONS, PLAYABLE_FILES))).toEqual({
		...ALLOWED_PLAY_AND_DOWNLOAD,
		...DENIED_MANAGEMENT,
	});
});

test("refuses playback and download until a profile is selected", () => {
	expect(metadataActions(metadataContext(ADMIN_PERMISSIONS, PLAYABLE_FILES, { hasProfile: false }))).toEqual({
		play: { allowed: false, code: "play.profile_required" },
		download: { allowed: false, code: "download.profile_required" },
		...ALLOWED_MANAGEMENT,
	});
});

test("refuses playback and download when a title has no media files", () => {
	expect(metadataActions(metadataContext(ADMIN_PERMISSIONS, []))).toEqual({
		play: { allowed: false, code: "play.no_files" },
		download: { allowed: false, code: "download.no_files" },
		...ALLOWED_MANAGEMENT,
	});
});

test("refuses playback and download when every file is disabled", () => {
	expect(metadataActions(metadataContext(ADMIN_PERMISSIONS, [{ isEnabled: false }, { isEnabled: false }]))).toEqual({
		play: { allowed: false, code: "play.unavailable" },
		download: { allowed: false, code: "download.unavailable" },
		...ALLOWED_MANAGEMENT,
	});
});

test("keeps playback but refuses download when the server disables downloads", () => {
	expect(metadataActions(metadataContext(USER_PERMISSIONS, PLAYABLE_FILES, { capabilities: DOWNLOADS_DISABLED }))).toEqual({
		play: { allowed: true },
		download: { allowed: false, code: "download.disabled" },
		...DENIED_MANAGEMENT,
	});
});

test("refuses playback and download from zero file counts even for an admin with a profile", () => {
	expect(metadataActionsFromCounts(countsContext(ADMIN_PERMISSIONS, { fileCount: 0, enabledCount: 0 }))).toEqual({
		play: { allowed: false, code: "play.no_files" },
		download: { allowed: false, code: "download.no_files" },
		...ALLOWED_MANAGEMENT,
	});
});

test("allows playback and download from many counts when one file is enabled", () => {
	expect(metadataActionsFromCounts(countsContext(USER_PERMISSIONS, { fileCount: 300, enabledCount: 1 }))).toEqual({
		...ALLOWED_PLAY_AND_DOWNLOAD,
		...DENIED_MANAGEMENT,
	});
});

test("refuses playback and download from many counts when no file is enabled", () => {
	expect(metadataActionsFromCounts(countsContext(USER_PERMISSIONS, { fileCount: 300, enabledCount: 0 }))).toEqual({
		play: { allowed: false, code: "play.unavailable" },
		download: { allowed: false, code: "download.unavailable" },
		...DENIED_MANAGEMENT,
	});
});

test("refuses playback and download from counts until a profile is selected", () => {
	expect(metadataActionsFromCounts(countsContext(ADMIN_PERMISSIONS, { fileCount: 1, enabledCount: 1 }, { hasProfile: false }))).toEqual({
		play: { allowed: false, code: "play.profile_required" },
		download: { allowed: false, code: "download.profile_required" },
		...ALLOWED_MANAGEMENT,
	});
});

test("offers playback when at least one file of a title is enabled", () => {
	expect(metadataActions(metadataContext(USER_PERMISSIONS, [{ isEnabled: false }, { isEnabled: true }])).play).toEqual({
		allowed: true,
	});
});

test("reports an unavailable file while keeping the admin's media permissions", () => {
	expect(mediaFileActions({ ...baseContext(ADMIN_PERMISSIONS), mediaFile: { isEnabled: false } })).toEqual({
		play: { allowed: false, code: "play.unavailable" },
		download: { allowed: false, code: "download.unavailable" },
		...ALLOWED_MANAGEMENT,
	});
});

test("refuses a regular user's media-file management while allowing playback", () => {
	expect(mediaFileActions({ ...baseContext(USER_PERMISSIONS), mediaFile: { isEnabled: true } })).toEqual({
		...ALLOWED_PLAY_AND_DOWNLOAD,
		...DENIED_MANAGEMENT,
	});
});

test("refuses playback and download when the profile policy blocks playback", () => {
	expect(metadataActions(metadataContext(USER_PERMISSIONS, PLAYABLE_FILES, { blockPlayback: true }))).toEqual({
		play: { allowed: false, code: "profile.playback_blocked" },
		download: { allowed: false, code: "profile.playback_blocked" },
		...DENIED_MANAGEMENT,
	});
});

test("keeps playback but refuses download when the profile policy blocks downloads", () => {
	expect(mediaFileActions({ ...baseContext(USER_PERMISSIONS, { blockDownloads: true }), mediaFile: { isEnabled: true } })).toEqual({
		play: { allowed: true },
		download: { allowed: false, code: "profile.downloads_blocked" },
		...DENIED_MANAGEMENT,
	});
});

test("derives the profile policy blocks into the action context unblocked by default", () => {
	expect(toResourceActionContext({ role: "user" }, { id: "profile-1" }, CAPABILITIES)).toEqual({
		permissions: USER_PERMISSIONS,
		capabilities: CAPABILITIES,
		hasProfile: true,
		blockPlayback: false,
		blockDownloads: false,
	});
	expect(
		toResourceActionContext({ role: "user" }, { id: "profile-1" }, CAPABILITIES, { blockPlayback: true, blockDownloads: true }),
	).toEqual({
		permissions: USER_PERMISSIONS,
		capabilities: CAPABILITIES,
		hasProfile: true,
		blockPlayback: true,
		blockDownloads: true,
	});
});

test("offers collection management only to a catalog editor", () => {
	const context = {
		permissions: ADMIN_PERMISSIONS,
		capabilities: CAPABILITIES,
		hasProfile: true,
		blockPlayback: false,
		blockDownloads: false,
	};
	expect(collectionActions(context)).toEqual({ manage: { allowed: true } });
	expect(collectionActions({ ...context, permissions: USER_PERMISSIONS })).toEqual({
		manage: { allowed: false, code: "permission.denied" },
	});
});

test("offers library management only to a library manager", () => {
	const context = {
		permissions: ADMIN_PERMISSIONS,
		capabilities: CAPABILITIES,
		hasProfile: true,
		blockPlayback: false,
		blockDownloads: false,
	};
	expect(libraryActions(context)).toEqual({ manage: { allowed: true } });
	expect(libraryActions({ ...context, permissions: USER_PERMISSIONS })).toEqual({
		manage: { allowed: false, code: "permission.denied" },
	});
});
