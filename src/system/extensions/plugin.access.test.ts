import { afterEach, describe, expect, test } from "bun:test";

import {
	currentPluginRequestContext,
	type PluginRequestContext,
	runWithPluginRequestContext,
} from "@/plugins/lifecycle/host/plugin-request-context.store";

import { pluginAccessBus } from "./plugin.access";

const PLUGIN_IDS = ["org.example.access", "org.example.broken", "org.example.slow"];

afterEach(() => {
	// The access bus is process-wide; a policy left behind would deny playback checks in later tests.
	for (const pluginId of PLUGIN_IDS) pluginAccessBus.offPlugin(pluginId);
});

describe("plugin access bus", () => {
	test("returns the first denial in registration order and skips policies that allow", async () => {
		pluginAccessBus.register("org.example.access", { id: "allows", beforeAccess: () => undefined });
		pluginAccessBus.register("org.example.access", {
			id: "expired",
			beforeAccess: () => ({ allowed: false, code: "EXPIRED", message: "Access expired" }),
		});
		pluginAccessBus.register("org.example.access", {
			id: "locked",
			beforeAccess: () => ({ allowed: false, code: "LOCKED", message: "Account locked" }),
		});

		await expect(pluginAccessBus.check({ userId: "user-1", resource: "stream", action: "play" })).resolves.toMatchObject({
			allowed: false,
			code: "EXPIRED",
		});
	});

	test("lists a plugin's policy ids in registration order without exposing the policies", () => {
		pluginAccessBus.register("org.example.access", { id: "first", beforeAccess: () => undefined });
		pluginAccessBus.register("org.example.access", { id: "second", beforeAccess: () => undefined });

		expect(pluginAccessBus.listPolicyIds("org.example.access")).toEqual(["first", "second"]);
		expect(pluginAccessBus.listPolicyIds("org.example.absent")).toEqual([]);
	});

	test("stops denying once the plugin's policies are removed", async () => {
		pluginAccessBus.register("org.example.access", {
			id: "expired",
			beforeAccess: () => ({ allowed: false, code: "EXPIRED", message: "Access expired" }),
		});

		await expect(pluginAccessBus.check({ userId: "user-1", resource: "stream", action: "play" })).resolves.toMatchObject({
			allowed: false,
			code: "EXPIRED",
		});

		pluginAccessBus.offPlugin("org.example.access");
		await expect(pluginAccessBus.check({ userId: "user-1", resource: "stream", action: "play" })).resolves.toBeUndefined();
	});

	test("fails closed when a policy throws", async () => {
		pluginAccessBus.register("org.example.broken", { id: "broken", beforeAccess: () => Promise.reject(new Error("unavailable")) });
		await expect(pluginAccessBus.check({ userId: "user-1", resource: "stream", action: "play" })).resolves.toEqual({
			allowed: false,
			code: "PLUGIN_ACCESS_UNAVAILABLE",
			message: "Access could not be verified",
		});
	});

	test("fails closed when a policy throws synchronously", async () => {
		pluginAccessBus.register("org.example.broken", {
			id: "broken",
			beforeAccess: () => {
				throw new Error("unavailable");
			},
		});
		await expect(pluginAccessBus.check({ userId: "user-1", resource: "stream", action: "play" })).resolves.toEqual({
			allowed: false,
			code: "PLUGIN_ACCESS_UNAVAILABLE",
			message: "Access could not be verified",
		});
	});

	test("fails closed when a policy times out", async () => {
		pluginAccessBus.register("org.example.slow", {
			id: "slow",
			beforeAccess: () =>
				new Promise(() => {
					// Never settles — the policy is expected to time out.
				}),
		});

		await expect(pluginAccessBus.check({ userId: "user-1", resource: "stream", action: "play" })).resolves.toEqual({
			allowed: false,
			code: "PLUGIN_ACCESS_UNAVAILABLE",
			message: "Access could not be verified",
		});
	});

	test("refuses a duplicate policy id with conflict code and attribution", () => {
		pluginAccessBus.register("org.example.access", { id: "gate", beforeAccess: () => undefined });

		expect(() => pluginAccessBus.register("org.example.access", { id: "gate", beforeAccess: () => undefined })).toThrow(
			expect.objectContaining({
				category: "conflict",
				code: "plugin.access_policy_duplicate",
				params: { policy: "gate" },
			}),
		);
	});

	test("stops denying once a policy is unsubscribed", async () => {
		const stop = pluginAccessBus.register("org.example.access", {
			id: "expired",
			beforeAccess: () => ({ allowed: false, code: "EXPIRED", message: "Access expired" }),
		});

		await expect(pluginAccessBus.check({ userId: "user-1", resource: "stream", action: "play" })).resolves.toMatchObject({
			code: "EXPIRED",
		});

		stop();

		await expect(pluginAccessBus.check({ userId: "user-1", resource: "stream", action: "play" })).resolves.toBeUndefined();
	});

	test("passes the access context to the policy", async () => {
		let seen: object = {};
		pluginAccessBus.register("org.example.access", {
			id: "observer",
			beforeAccess: (context) => {
				seen = context;

				return undefined;
			},
		});

		await expect(pluginAccessBus.check({ userId: "user-1", resource: "stream", action: "play" })).resolves.toBeUndefined();

		expect(seen).toEqual({ userId: "user-1", resource: "stream", action: "play" });
	});
});

describe("plugin access bus request context", () => {
	test("does not expose the calling route's plugin request context to a policy", async () => {
		const routeContext: PluginRequestContext = {
			pluginId: "org.example.caller-route",
			user: { id: "user-1", role: "user" },
			profileId: "profile-1",
			isPublic: false,
		};
		const seen: Array<string | undefined> = [];
		pluginAccessBus.register("org.example.access", {
			id: "observer",
			beforeAccess: async () => {
				seen.push(currentPluginRequestContext()?.pluginId);
				await Promise.resolve();
				seen.push(currentPluginRequestContext()?.pluginId);

				return undefined;
			},
		});

		const contextAfterCheck = await runWithPluginRequestContext(routeContext, async () => {
			await expect(pluginAccessBus.check({ userId: "user-1", resource: "stream", action: "play" })).resolves.toBeUndefined();

			return currentPluginRequestContext()?.pluginId;
		});

		expect(seen).toEqual([undefined, undefined]);
		expect(contextAfterCheck).toBe("org.example.caller-route");
	});
});

describe("plugin access bus policy presence", () => {
	test("reports policies only while a plugin has one registered", () => {
		expect(pluginAccessBus.hasPolicies()).toBeFalse();

		pluginAccessBus.register("org.example.access", { id: "gate", beforeAccess: () => undefined });
		expect(pluginAccessBus.hasPolicies()).toBeTrue();

		pluginAccessBus.offPlugin("org.example.access");
		expect(pluginAccessBus.hasPolicies()).toBeFalse();
	});

	test("stops reporting policies once the registration is unsubscribed", () => {
		const stop = pluginAccessBus.register("org.example.access", { id: "gate", beforeAccess: () => undefined });
		expect(pluginAccessBus.hasPolicies()).toBeTrue();

		stop();
		expect(pluginAccessBus.hasPolicies()).toBeFalse();
	});
});
