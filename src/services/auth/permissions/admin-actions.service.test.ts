import { expect, test } from "bun:test";

import type { Permission } from "@reelvault/sdk/common";

import { adminUserActions, downloadActions, pluginActions, updateActions } from "./admin-actions.service";

const adminPermissions: readonly Permission[] = ["user.manage", "plugin.manage", "server.update", "download.manage", "playback.play"];
const userPermissions: readonly Permission[] = ["playback.play", "playlists.manage.own"];

test("an administrator may manage and delete another account", () => {
	const actions = adminUserActions({ permissions: adminPermissions, target: { role: "user" }, isSelf: false, isLastAdmin: false });

	expect(actions).toEqual({ manage: { allowed: true }, delete: { allowed: true } });
});

test("an administrator cannot manage or delete their own account", () => {
	const actions = adminUserActions({ permissions: adminPermissions, target: { role: "admin" }, isSelf: true, isLastAdmin: true });

	expect(actions).toEqual({
		manage: { allowed: false, code: "user.self" },
		delete: { allowed: false, code: "user.self" },
	});
});

test("the last administrator can be managed but not deleted", () => {
	const actions = adminUserActions({ permissions: adminPermissions, target: { role: "admin" }, isSelf: false, isLastAdmin: true });

	expect(actions).toEqual({ manage: { allowed: true }, delete: { allowed: false, code: "user.last_admin" } });
});

test("a user without user.manage gets no account actions", () => {
	const actions = adminUserActions({ permissions: userPermissions, target: { role: "user" }, isSelf: false, isLastAdmin: false });

	expect(actions).toEqual({
		manage: { allowed: false, code: "permission.denied" },
		delete: { allowed: false, code: "permission.denied" },
	});
});

test("an enabled plugin offers all package and configuration actions to an administrator", () => {
	const actions = pluginActions({ permissions: adminPermissions, status: { state: "enabled" } });

	expect(actions).toEqual({
		install: { allowed: true },
		edit: { allowed: true },
		manage: { allowed: true },
		delete: { allowed: true },
	});
});

test("a disabled plugin refuses configuration but still offers enabling", () => {
	const actions = pluginActions({ permissions: adminPermissions, status: { state: "disabled" } });

	expect(actions.edit).toEqual({ allowed: false, code: "plugin.disabled" });
	expect(actions.manage).toEqual({ allowed: true });
});

test("a pinned plugin refuses install and uninstall", () => {
	const actions = pluginActions({ permissions: adminPermissions, status: { state: "enabled", pinned: true } });

	expect(actions.install).toEqual({ allowed: false, code: "plugin.pinned" });
	expect(actions.delete).toEqual({ allowed: false, code: "plugin.pinned" });
});

test("a failed plugin stays actionable because every action retries its load", () => {
	const actions = pluginActions({ permissions: adminPermissions, status: { state: "failed", errorCode: "plugin.manifest_invalid" } });

	expect(actions).toEqual({
		install: { allowed: true },
		edit: { allowed: true },
		manage: { allowed: true },
		delete: { allowed: true },
	});
});

test("an unloaded plugin refuses lifecycle actions as incompatible", () => {
	const actions = pluginActions({ permissions: adminPermissions, status: { state: "unloaded" } });

	expect(actions.install).toEqual({ allowed: false, code: "plugin.incompatible" });
	expect(actions.edit).toEqual({ allowed: false, code: "plugin.incompatible" });
	expect(actions.manage).toEqual({ allowed: false, code: "plugin.incompatible" });
});

test("a user without plugin.manage gets no plugin actions", () => {
	const actions = pluginActions({ permissions: userPermissions, status: { state: "enabled" } });

	expect(actions.install).toEqual({ allowed: false, code: "permission.denied" });
	expect(actions.delete).toEqual({ allowed: false, code: "permission.denied" });
});

const updatableStatus = {
	serverUpdateAvailable: true,
	webUpdateAvailable: false,
	serverRollbackAvailable: true,
	webRollbackAvailable: false,
	installType: "archive" as const,
	job: null,
};

test("active streams block a server install and rollback", () => {
	const actions = updateActions({ permissions: adminPermissions, status: updatableStatus, activeStreams: 2 });

	expect(actions.install).toEqual({ allowed: false, code: "update.active_streams" });
	expect(actions.rollback).toEqual({ allowed: false, code: "update.active_streams" });
	expect(actions.cancel).toEqual({ allowed: false, code: "update.cancel_unavailable" });
});

test("an available update can be installed while a download job can still be cancelled", () => {
	const actions = updateActions({
		permissions: adminPermissions,
		status: { ...updatableStatus, job: { state: "verifying" } },
		activeStreams: 0,
	});

	expect(actions.install).toEqual({ allowed: true });
	expect(actions.cancel).toEqual({ allowed: true });
});

test("a job past the swap cannot be cancelled", () => {
	const actions = updateActions({
		permissions: adminPermissions,
		status: { ...updatableStatus, job: { state: "swapping" } },
		activeStreams: 0,
	});

	expect(actions.cancel).toEqual({ allowed: false, code: "update.cancel_unavailable" });
});

test("no available update refuses install and rollback", () => {
	const actions = updateActions({
		permissions: adminPermissions,
		status: { ...updatableStatus, serverUpdateAvailable: false, serverRollbackAvailable: false },
		activeStreams: 0,
	});

	expect(actions.install).toEqual({ allowed: false, code: "update.no_update" });
	expect(actions.rollback).toEqual({ allowed: false, code: "update.no_update" });
});

test("a user without server.update gets no update actions", () => {
	const actions = updateActions({ permissions: userPermissions, status: updatableStatus, activeStreams: 0 });

	expect(actions.install).toEqual({ allowed: false, code: "permission.denied" });
	expect(actions.rollback).toEqual({ allowed: false, code: "permission.denied" });
	expect(actions.cancel).toEqual({ allowed: false, code: "permission.denied" });
});

test("a processing download can be cancelled and deleted but not retried", () => {
	const actions = downloadActions({ permissions: userPermissions, status: "processing" });

	expect(actions.refresh).toEqual({ allowed: false, code: "download.not_retryable" });
	expect(actions.cancel).toEqual({ allowed: true });
	expect(actions.delete).toEqual({ allowed: true });
});

test("a completed download refuses retry and cancel but can be deleted", () => {
	const actions = downloadActions({ permissions: adminPermissions, status: "completed" });

	expect(actions.refresh).toEqual({ allowed: false, code: "download.not_retryable" });
	expect(actions.cancel).toEqual({ allowed: false, code: "download.cancel_unavailable" });
	expect(actions.delete).toEqual({ allowed: true });
});

test("a failed download can be retried", () => {
	const actions = downloadActions({ permissions: userPermissions, status: "failed" });

	expect(actions.refresh).toEqual({ allowed: true });
	expect(actions.cancel).toEqual({ allowed: false, code: "download.cancel_unavailable" });
});

test("a session without download permission gets no download actions", () => {
	const actions = downloadActions({ permissions: [], status: "pending" });

	expect(actions.cancel).toEqual({ allowed: false, code: "permission.denied" });
	expect(actions.delete).toEqual({ allowed: false, code: "permission.denied" });
});
