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
	"watchlist.manage.own",
];
const USER_PERMISSIONS: Permission[] = ["playback.play", "watchlist.manage.own"];
const CAPABILITIES = { trickplay: false, downloads: true };
const DOWNLOADS_DISABLED = { trickplay: false, downloads: false };
const PLAYABLE_FILES = [{ isEnabled: true }];

test("derives action inputs from the session role, profile and live capabilities", () => {
	expect(toResourceActionContext({ role: "user" }, { id: "profile-1" }, CAPABILITIES)).toEqual({
		permissions: USER_PERMISSIONS,
		capabilities: { trickplay: false, downloads: true },
		hasProfile: true,
	});
});

test("reports no selected profile as a session fact", () => {
	expect(toResourceActionContext({ role: "admin" }, null, CAPABILITIES)).toEqual({
		permissions: ADMIN_PERMISSIONS,
		capabilities: { trickplay: false, downloads: true },
		hasProfile: false,
	});
});

test("offers an admin every title action when a profile and a playable file are present", () => {
	expect(
		metadataActions({
			permissions: ADMIN_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: true,
			mediaFiles: PLAYABLE_FILES,
		}),
	).toEqual({
		play: { allowed: true },
		download: { allowed: true },
		edit: { allowed: true },
		delete: { allowed: true },
		refresh: { allowed: true },
		identify: { allowed: true },
		manage: { allowed: true },
	});
});

test("offers a regular user playback and download but denies catalog management", () => {
	expect(
		metadataActions({
			permissions: USER_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: true,
			mediaFiles: PLAYABLE_FILES,
		}),
	).toEqual({
		play: { allowed: true },
		download: { allowed: true },
		edit: { allowed: false, reason: "permission.denied" },
		delete: { allowed: false, reason: "permission.denied" },
		refresh: { allowed: false, reason: "permission.denied" },
		identify: { allowed: false, reason: "permission.denied" },
		manage: { allowed: false, reason: "permission.denied" },
	});
});

test("refuses playback and download until a profile is selected", () => {
	expect(
		metadataActions({
			permissions: ADMIN_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: false,
			mediaFiles: PLAYABLE_FILES,
		}),
	).toEqual({
		play: { allowed: false, reason: "play.profile_required" },
		download: { allowed: false, reason: "download.profile_required" },
		edit: { allowed: true },
		delete: { allowed: true },
		refresh: { allowed: true },
		identify: { allowed: true },
		manage: { allowed: true },
	});
});

test("refuses playback and download when a title has no media files", () => {
	expect(
		metadataActions({
			permissions: ADMIN_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: true,
			mediaFiles: [],
		}),
	).toEqual({
		play: { allowed: false, reason: "play.no_files" },
		download: { allowed: false, reason: "download.no_files" },
		edit: { allowed: true },
		delete: { allowed: true },
		refresh: { allowed: true },
		identify: { allowed: true },
		manage: { allowed: true },
	});
});

test("refuses playback and download when every file is disabled", () => {
	expect(
		metadataActions({
			permissions: ADMIN_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: true,
			mediaFiles: [{ isEnabled: false }, { isEnabled: false }],
		}),
	).toEqual({
		play: { allowed: false, reason: "play.unavailable" },
		download: { allowed: false, reason: "download.unavailable" },
		edit: { allowed: true },
		delete: { allowed: true },
		refresh: { allowed: true },
		identify: { allowed: true },
		manage: { allowed: true },
	});
});

test("keeps playback but refuses download when the server disables downloads", () => {
	expect(
		metadataActions({
			permissions: USER_PERMISSIONS,
			capabilities: DOWNLOADS_DISABLED,
			hasProfile: true,
			mediaFiles: PLAYABLE_FILES,
		}),
	).toEqual({
		play: { allowed: true },
		download: { allowed: false, reason: "download.disabled" },
		edit: { allowed: false, reason: "permission.denied" },
		delete: { allowed: false, reason: "permission.denied" },
		refresh: { allowed: false, reason: "permission.denied" },
		identify: { allowed: false, reason: "permission.denied" },
		manage: { allowed: false, reason: "permission.denied" },
	});
});

test("refuses playback and download from zero file counts even for an admin with a profile", () => {
	expect(
		metadataActionsFromCounts({
			permissions: ADMIN_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: true,
			mediaFileCounts: { fileCount: 0, enabledCount: 0 },
		}),
	).toEqual({
		play: { allowed: false, reason: "play.no_files" },
		download: { allowed: false, reason: "download.no_files" },
		edit: { allowed: true },
		delete: { allowed: true },
		refresh: { allowed: true },
		identify: { allowed: true },
		manage: { allowed: true },
	});
});

test("allows playback and download from many counts when one file is enabled", () => {
	expect(
		metadataActionsFromCounts({
			permissions: USER_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: true,
			mediaFileCounts: { fileCount: 300, enabledCount: 1 },
		}),
	).toEqual({
		play: { allowed: true },
		download: { allowed: true },
		edit: { allowed: false, reason: "permission.denied" },
		delete: { allowed: false, reason: "permission.denied" },
		refresh: { allowed: false, reason: "permission.denied" },
		identify: { allowed: false, reason: "permission.denied" },
		manage: { allowed: false, reason: "permission.denied" },
	});
});

test("refuses playback and download from many counts when no file is enabled", () => {
	expect(
		metadataActionsFromCounts({
			permissions: USER_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: true,
			mediaFileCounts: { fileCount: 300, enabledCount: 0 },
		}),
	).toEqual({
		play: { allowed: false, reason: "play.unavailable" },
		download: { allowed: false, reason: "download.unavailable" },
		edit: { allowed: false, reason: "permission.denied" },
		delete: { allowed: false, reason: "permission.denied" },
		refresh: { allowed: false, reason: "permission.denied" },
		identify: { allowed: false, reason: "permission.denied" },
		manage: { allowed: false, reason: "permission.denied" },
	});
});

test("refuses playback and download from counts until a profile is selected", () => {
	expect(
		metadataActionsFromCounts({
			permissions: ADMIN_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: false,
			mediaFileCounts: { fileCount: 1, enabledCount: 1 },
		}),
	).toEqual({
		play: { allowed: false, reason: "play.profile_required" },
		download: { allowed: false, reason: "download.profile_required" },
		edit: { allowed: true },
		delete: { allowed: true },
		refresh: { allowed: true },
		identify: { allowed: true },
		manage: { allowed: true },
	});
});

test("offers playback when at least one file of a title is enabled", () => {
	expect(
		metadataActions({
			permissions: USER_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: true,
			mediaFiles: [{ isEnabled: false }, { isEnabled: true }],
		}).play,
	).toEqual({ allowed: true });
});

test("reports an unavailable file while keeping the admin's media permissions", () => {
	expect(
		mediaFileActions({
			permissions: ADMIN_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: true,
			mediaFile: { isEnabled: false },
		}),
	).toEqual({
		play: { allowed: false, reason: "play.unavailable" },
		download: { allowed: false, reason: "download.unavailable" },
		edit: { allowed: true },
		delete: { allowed: true },
		refresh: { allowed: true },
		identify: { allowed: true },
		manage: { allowed: true },
	});
});

test("refuses a regular user's media-file management while allowing playback", () => {
	expect(
		mediaFileActions({
			permissions: USER_PERMISSIONS,
			capabilities: CAPABILITIES,
			hasProfile: true,
			mediaFile: { isEnabled: true },
		}),
	).toEqual({
		play: { allowed: true },
		download: { allowed: true },
		edit: { allowed: false, reason: "permission.denied" },
		delete: { allowed: false, reason: "permission.denied" },
		refresh: { allowed: false, reason: "permission.denied" },
		identify: { allowed: false, reason: "permission.denied" },
		manage: { allowed: false, reason: "permission.denied" },
	});
});

test("offers collection management only to a catalog editor", () => {
	const context = { permissions: ADMIN_PERMISSIONS, capabilities: CAPABILITIES, hasProfile: true };
	expect(collectionActions(context)).toEqual({ manage: { allowed: true } });
	expect(collectionActions({ ...context, permissions: USER_PERMISSIONS })).toEqual({
		manage: { allowed: false, reason: "permission.denied" },
	});
});

test("offers library management only to a library manager", () => {
	const context = { permissions: ADMIN_PERMISSIONS, capabilities: CAPABILITIES, hasProfile: true };
	expect(libraryActions(context)).toEqual({ manage: { allowed: true } });
	expect(libraryActions({ ...context, permissions: USER_PERMISSIONS })).toEqual({
		manage: { allowed: false, reason: "permission.denied" },
	});
});
