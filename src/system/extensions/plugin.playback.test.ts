import { afterEach, describe, expect, test } from "bun:test";

import {
	currentPluginRequestContext,
	type PluginRequestContext,
	runWithPluginRequestContext,
} from "@/plugins/lifecycle/host/plugin-request-context.store";

import { pluginPlaybackBus } from "./plugin.playback";

const context = { sessionId: "session-1", mediaFileId: "file-1", profileId: "profile-1", userId: "user-1" };
const registered: string[] = [];

afterEach(() => {
	for (const pluginId of registered.splice(0)) pluginPlaybackBus.offPlugin(pluginId);
});

describe("plugin playback authorization", () => {
	test("a plugin denial stops playback with the denying plugin and its reason", async () => {
		registered.push("org.example.guard");
		pluginPlaybackBus.register("org.example.guard", {
			authorize: async () => ({ allowed: false, code: "region_blocked" }),
			terminate: async () => true,
		});

		await expect(pluginPlaybackBus.authorize(context)).rejects.toMatchObject({
			category: "forbidden",
			code: "stream.plugin_denied",
			params: { pluginId: "org.example.guard", reason: "region_blocked" },
		});
	});

	test("an authorizer that allows playback lets session creation continue", async () => {
		registered.push("org.example.guard");
		const received: Array<typeof context> = [];
		pluginPlaybackBus.register("org.example.guard", {
			authorize: (input) => {
				received.push(input);

				return Promise.resolve({ allowed: true });
			},
			terminate: async () => true,
		});

		await expect(pluginPlaybackBus.authorize(context)).resolves.toBeUndefined();
		expect(received).toEqual([context]);
	});

	test("a synchronously allowing authorizer lets session creation continue", async () => {
		registered.push("org.example.guard");
		pluginPlaybackBus.register("org.example.guard", {
			authorize: () => ({ allowed: true }),
			terminate: async () => true,
		});

		await expect(pluginPlaybackBus.authorize(context)).resolves.toBeUndefined();
	});

	test("an authorizer that throws synchronously is treated as a denial", async () => {
		registered.push("org.example.guard");
		pluginPlaybackBus.register("org.example.guard", {
			authorize: () => {
				throw new Error("authorizer crashed");
			},
			terminate: async () => true,
		});

		await expect(pluginPlaybackBus.authorize(context)).rejects.toMatchObject({
			category: "forbidden",
			code: "stream.plugin_denied",
			params: { pluginId: "org.example.guard", reason: "PLUGIN_AUTHORIZE_UNAVAILABLE" },
		});
	});

	test("an authorizer cannot change the context the next authorizer or the caller sees", async () => {
		registered.push("org.example.first", "org.example.second");
		const seenSessions: string[] = [];
		pluginPlaybackBus.register("org.example.first", {
			authorize: (input) => {
				// Each authorizer gets its own mutable clone: mutating it is
				// visible to itself, but reaches neither the next authorizer
				// nor the caller's context.
				input.sessionId = "mutated-session";
				seenSessions.push(input.sessionId);

				return Promise.resolve({ allowed: true });
			},
			terminate: async () => true,
		});
		pluginPlaybackBus.register("org.example.second", {
			authorize: (input) => {
				seenSessions.push(input.sessionId);

				return Promise.resolve({ allowed: true });
			},
			terminate: async () => true,
		});

		await expect(pluginPlaybackBus.authorize(context)).resolves.toBeUndefined();
		expect(seenSessions).toEqual(["mutated-session", "session-1"]);
		expect(context.sessionId).toBe("session-1");
	});

	test("a plugin without the capability leaves playback allowed by default", async () => {
		await expect(pluginPlaybackBus.authorize(context)).resolves.toBeUndefined();
	});

	test("an authorizer that fails is treated as a denial", async () => {
		registered.push("org.example.guard");
		pluginPlaybackBus.register("org.example.guard", {
			authorize: () => Promise.reject(new Error("authorizer crashed")),
			terminate: async () => true,
		});

		await expect(pluginPlaybackBus.authorize(context)).rejects.toMatchObject({
			category: "forbidden",
			code: "stream.plugin_denied",
			params: { pluginId: "org.example.guard", reason: "PLUGIN_AUTHORIZE_UNAVAILABLE" },
		});
	});

	test("unregistering a plugin restores the default allow", async () => {
		pluginPlaybackBus.register("org.example.guard", {
			authorize: async () => ({ allowed: false, code: "region_blocked" }),
			terminate: async () => true,
		});
		pluginPlaybackBus.offPlugin("org.example.guard");

		await expect(pluginPlaybackBus.authorize(context)).resolves.toBeUndefined();
	});
});

describe("plugin playback authorization request context", () => {
	test("does not expose the calling route's plugin request context to an authorizer", async () => {
		registered.push("org.example.guard");
		const routeContext: PluginRequestContext = {
			pluginId: "org.example.caller-route",
			user: { id: "user-1", role: "user" },
			profileId: "profile-1",
			isPublic: false,
		};
		const seen: Array<string | undefined> = [];
		pluginPlaybackBus.register("org.example.guard", {
			authorize: async () => {
				seen.push(currentPluginRequestContext()?.pluginId);
				await Promise.resolve();
				seen.push(currentPluginRequestContext()?.pluginId);

				return { allowed: true };
			},
			terminate: async () => true,
		});

		const contextAfterAuthorize = await runWithPluginRequestContext(routeContext, async () => {
			await expect(pluginPlaybackBus.authorize(context)).resolves.toBeUndefined();

			return currentPluginRequestContext()?.pluginId;
		});

		expect(seen).toEqual([undefined, undefined]);
		expect(contextAfterAuthorize).toBe("org.example.caller-route");
	});
});
