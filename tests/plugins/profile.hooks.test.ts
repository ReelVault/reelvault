import { afterEach, describe, expect, it } from "bun:test";

import { rejectPluginHook } from "@reelvault/sdk/plugin";

import { insertVerifiedUser } from "../helpers/rows.fixture";
import { useTestDatabase } from "../helpers/test-database.helper";
import { waitFor } from "../helpers/wait.helper";

const { pluginHookBus } = await import("@/system/extensions/plugin.hooks");
const { pluginEventBus } = await import("@/system/extensions/plugin.events");
const { authUserCreated } = await import("@/integrations/better-auth/better-auth.ports");
const { profilesService } = await import("@/services/users/profiles/profiles.service");
const { adminUsersService } = await import("@/services/admin/users/admin-users.service");
const { profilesRepository } = await import("@/repositories/users/profiles/profiles.repository");

const db = useTestDatabase();

const unsubscribers: Array<() => void> = [];

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

async function seedViewer(): Promise<void> {
	await insertVerifiedUser(db.client(), "user-1", "Viewer");
}

async function storedNames(userId: string): Promise<string[]> {
	return (await profilesRepository.findByUserId(userId)).map((profile) => profile.name);
}

describe("beforeProfileCreate hook on self-service profile creation", () => {
	it("stores the profile name a hook returns", async () => {
		await seedViewer();
		unsubscribers.push(
			pluginHookBus.register("profile-plugin", "beforeProfileCreate", ({ candidate }) => ({ ...candidate, name: "Renamed kids" })),
		);

		await profilesService.create({ name: "Kids" }, undefined, "user-1");

		expect(await storedNames("user-1")).toEqual(["Renamed kids"]);
	});

	it("refuses a hook that moves the profile to another account", async () => {
		await seedViewer();
		unsubscribers.push(
			pluginHookBus.register("profile-plugin", "beforeProfileCreate", ({ candidate }) => ({ ...candidate, userId: "user-2" })),
		);

		await expect(profilesService.create({ name: "Kids" }, undefined, "user-1")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
		});
		expect(await storedNames("user-1")).toEqual([]);
	});

	it("refuses a hook that returns an empty profile name", async () => {
		await seedViewer();
		unsubscribers.push(pluginHookBus.register("profile-plugin", "beforeProfileCreate", ({ candidate }) => ({ ...candidate, name: "" })));

		await expect(profilesService.create({ name: "Kids" }, undefined, "user-1")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
		});
		expect(await storedNames("user-1")).toEqual([]);
	});

	it("surfaces a hook rejection to the caller and stores nothing", async () => {
		await seedViewer();
		unsubscribers.push(
			pluginHookBus.register("profile-plugin", "beforeProfileCreate", () => {
				rejectPluginHook("profile quota reached");
			}),
		);

		await expect(profilesService.create({ name: "Kids" }, undefined, "user-1")).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
		});
		expect(await storedNames("user-1")).toEqual([]);
	});

	it("stores the requested profile name when no hook is registered", async () => {
		await seedViewer();

		await profilesService.create({ name: "Kids" }, undefined, "user-1");

		expect(await storedNames("user-1")).toEqual(["Kids"]);
	});

	it("refuses an empty profile name when no hook is registered", async () => {
		await seedViewer();

		await expect(profilesService.create({ name: "" }, undefined, "user-1")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
		});
		expect(await storedNames("user-1")).toEqual([]);
	});
});

describe("beforeProfileCreate hook on administrator profile creation", () => {
	it("stores the profile name a hook returns for an administrator's new profile", async () => {
		await seedViewer();
		unsubscribers.push(
			pluginHookBus.register("profile-plugin", "beforeProfileCreate", ({ candidate }) => ({ ...candidate, name: "Admin renamed" })),
		);

		await adminUsersService.createProfile("user-1", { name: "Kids" });

		expect(await storedNames("user-1")).toEqual(["Admin renamed"]);
	});
});

describe("beforeProfileCreate hook on the profile created with a new account", () => {
	it("stores the first profile name a hook returns", async () => {
		await seedViewer();
		unsubscribers.push(
			pluginHookBus.register("profile-plugin", "beforeProfileCreate", ({ candidate }) => ({ ...candidate, name: "Renamed first" })),
		);

		await authUserCreated().onUserCreated({ id: "user-1", name: "Viewer" });

		expect(await storedNames("user-1")).toEqual(["Renamed first"]);
	});

	it("surfaces a hook rejection and stores no profile", async () => {
		await seedViewer();
		unsubscribers.push(
			pluginHookBus.register("profile-plugin", "beforeProfileCreate", () => {
				rejectPluginHook("first profile refused");
			}),
		);

		await expect(authUserCreated().onUserCreated({ id: "user-1", name: "Viewer" })).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
		});
		expect(await storedNames("user-1")).toEqual([]);
	});
});

describe("profile events", () => {
	it("announces a created profile with its id and owner", async () => {
		await seedViewer();
		const received: Array<{ profileId: string; userId: string }> = [];
		unsubscribers.push(
			pluginEventBus.on("event-observer", "profile.created", (payload) => {
				received.push({ profileId: payload.profileId, userId: payload.userId });
			}),
		);

		const created = await profilesService.create({ name: "Kids" }, undefined, "user-1");
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ profileId: created.id, userId: "user-1" }]);
	});

	it("announces a deleted profile with its id and owner", async () => {
		await seedViewer();
		const created = await profilesService.create({ name: "Kids" }, undefined, "user-1");
		const received: Array<{ profileId: string; userId: string }> = [];
		unsubscribers.push(
			pluginEventBus.on("event-observer", "profile.deleted", (payload) => {
				received.push({ profileId: payload.profileId, userId: payload.userId });
			}),
		);

		await profilesService.delete(created.id, "user-1");
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ profileId: created.id, userId: "user-1" }]);
	});
});
