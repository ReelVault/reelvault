import { expect, test } from "bun:test";

import type { Permission } from "@reelvault/sdk/common";

import { normalizeAccountRole } from "@/utils/auth/role.utils";

import { getNavigation, getPermissions, getProfilePermissions, hasPermission } from "./permission.service";

const ALL_PERMISSIONS: Permission[] = [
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

const SELF_SERVICE_PERMISSIONS: Permission[] = ["playback.play", "playlists.manage.own"];

const USER_PAGES = ["home", "library", "search", "history", "collections", "playlists", "player", "settings", "my", "downloads", "remote"];
const ADMIN_PAGES = [
	"admin.dashboard",
	"admin.libraries",
	"admin.metadata",
	"admin.media",
	"admin.users",
	"admin.plugins",
	"admin.settings",
	"admin.audit",
	"admin.jobs",
	"admin.updates",
	"admin.backups",
];

test("an admin holds every documented permission", () => {
	expect(getPermissions({ role: "admin" })).toEqual(ALL_PERMISSIONS);
});

test("a regular user holds only playback and own-playlists permissions", () => {
	expect(getPermissions({ role: "user" })).toEqual(SELF_SERVICE_PERMISSIONS);
});

test("an administrator with a read-only API key holds only self-service permissions", () => {
	expect(getPermissions({ role: "admin" }, "read_only")).toEqual(SELF_SERVICE_PERMISSIONS);
	expect(getProfilePermissions({ role: "admin" }, { lockSwitching: false }, "read_only")).toEqual(SELF_SERVICE_PERMISSIONS);
});

test("a switch-locked profile keeps only the self-service permissions", () => {
	expect(getProfilePermissions({ role: "admin" }, { lockSwitching: true })).toEqual(SELF_SERVICE_PERMISSIONS);
});

test("anonymous holds no permissions under a switch-locked policy", () => {
	expect(getProfilePermissions(null, { lockSwitching: true })).toEqual([]);
});

test("an administrator with a full API key keeps every permission", () => {
	expect(getPermissions({ role: "admin" }, "full")).toEqual(ALL_PERMISSIONS);
});

test("an unknown stored role normalizes to a regular user and anonymous holds no permissions", () => {
	expect(getPermissions({ role: normalizeAccountRole("viewer") })).toEqual(SELF_SERVICE_PERMISSIONS);
	expect(getPermissions(null)).toEqual([]);
});

test("hasPermission reflects the role mapping", () => {
	expect(hasPermission({ role: "admin" }, "user.manage")).toBe(true);
	expect(hasPermission({ role: "user" }, "user.manage")).toBe(false);
	expect(hasPermission({ role: "user" }, "playback.play")).toBe(true);
	expect(hasPermission(null, "playback.play")).toBe(false);
});

test("admin navigation offers admin pages and hides nothing", () => {
	expect(getNavigation(getPermissions({ role: "admin" }))).toEqual({
		admin: ADMIN_PAGES,
		user: USER_PAGES,
		hidden: [],
		pluginPages: [],
	});
});

test("user navigation offers self-service pages and hides the admin pages", () => {
	expect(getNavigation(getPermissions({ role: "user" }))).toEqual({
		admin: [],
		user: USER_PAGES,
		hidden: ADMIN_PAGES,
		pluginPages: [],
	});
});

test("anonymous navigation offers no pages", () => {
	expect(getNavigation(getPermissions(null))).toEqual({
		admin: [],
		user: [],
		hidden: [...ADMIN_PAGES, ...USER_PAGES],
		pluginPages: [],
	});
});

test("a policy playback block hides the player and remote pages from every list, even for an administrator", () => {
	expect(
		getNavigation(getPermissions({ role: "admin" }), { blockPlayback: true, blockDownloads: false, blockProfileCreation: false }),
	).toEqual({
		admin: ADMIN_PAGES,
		user: USER_PAGES.filter((pageId) => pageId !== "player" && pageId !== "remote"),
		hidden: ["player", "remote"],
		pluginPages: [],
	});
});

test("a downloads block hides the downloads page without hiding playback or remote", () => {
	const navigation = getNavigation(getPermissions({ role: "user" }), {
		blockPlayback: false,
		blockDownloads: true,
		blockProfileCreation: false,
	});

	expect(navigation.hidden).toContain("downloads");
	expect(navigation.user).not.toContain("downloads");
	expect(navigation.user).toContain("player");
	expect(navigation.user).toContain("remote");
});

test("a playback block hides the player and remote pages", () => {
	const navigation = getNavigation(getPermissions({ role: "user" }), {
		blockPlayback: true,
		blockDownloads: false,
		blockProfileCreation: false,
	});

	expect(navigation.hidden).toContain("player");
	expect(navigation.hidden).toContain("remote");
	expect(navigation.user).not.toContain("player");
	expect(navigation.user).not.toContain("remote");
	expect(navigation.user).toContain("downloads");
});

test("a creation block hides the profile page without hiding playback", () => {
	expect(
		getNavigation(getPermissions({ role: "user" }), { blockPlayback: false, blockDownloads: false, blockProfileCreation: true }),
	).toEqual({
		admin: [],
		user: USER_PAGES.filter((pageId) => pageId !== "my"),
		hidden: [...ADMIN_PAGES, "my"],
		pluginPages: [],
	});
});
