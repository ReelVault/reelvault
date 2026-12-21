import { describe, expect, test } from "bun:test";

import { PluginHookRejection, rejectPluginHook } from "@reelvault/sdk/plugin";

import {
	currentPluginRequestContext,
	type PluginRequestContext,
	runWithPluginRequestContext,
} from "@/plugins/lifecycle/host/plugin-request-context.store";
import { DomainError } from "@/utils/errors/domain.errors";

import { assertHookChangesAllowed, PluginHookBus } from "./plugin.hooks";

const candidate = {
	type: "movie" as const,
	identity: { providerId: "tmdb", entityType: "movie" as const, externalId: "123" },
	title: "Original title",
	artwork: [],
};

describe("plugin hook bus", () => {
	test("applies metadata transformations in registration order and supports unsubscribe", async () => {
		const bus = new PluginHookBus();
		const unsubscribe = bus.register("first", "beforeMetadataSave", ({ candidate: input }) => ({ ...input, title: "Normalized title" }));
		bus.register("second", "beforeMetadataSave", ({ candidate: input }) => ({ ...input, overview: `${input.title} overview` }));

		const result = await bus.run("beforeMetadataSave", candidate);
		expect(result).toEqual({ ...candidate, title: "Normalized title", overview: "Normalized title overview" });

		unsubscribe();
		expect(await bus.run("beforeMetadataSave", candidate)).toEqual({ ...candidate, overview: "Original title overview" });
	});

	test("reports an explicit hook rejection as forbidden and isolates ordinary hook failures", async () => {
		const bus = new PluginHookBus();
		const ran: string[] = [];
		bus.register("broken", "beforeMetadataSave", () => {
			throw new Error("unexpected plugin failure");
		});
		bus.register("after-broken", "beforeMetadataSave", ({ candidate: input }) => {
			ran.push("after-broken");

			return { ...input, title: "Applied after failure" };
		});
		bus.register("rejecting", "beforeMetadataSave", () => rejectPluginHook("blocked by policy"));
		bus.register("after-rejection", "beforeMetadataSave", () => {
			ran.push("after-rejection");

			return undefined;
		});

		const failure: unknown = await bus.run("beforeMetadataSave", candidate).catch((error: unknown) => error);

		if (!(failure instanceof DomainError)) throw new Error("Expected a DomainError");
		expect(failure).toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
			params: { hook: "beforeMetadataSave", plugin: "rejecting" },
		});
		expect(failure.cause).toBeInstanceOf(PluginHookRejection);
		// The ordinary failure is skipped, so the next hook runs; the explicit rejection stops the chain.
		expect(ran).toEqual(["after-broken"]);
	});

	test("isolates a timed out hook and continues with later hooks", async () => {
		const bus = new PluginHookBus(1);
		bus.register(
			"timed-out",
			"beforeMetadataSave",
			() =>
				new Promise<never>(() => {
					// Never settles — the hook is expected to time out.
				}),
		);
		bus.register("later", "beforeMetadataSave", ({ candidate: input }) => ({ ...input, title: "Recovered title" }));

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toEqual({ ...candidate, title: "Recovered title" });
	});

	test("hands every hook a frozen candidate, so one plugin cannot change what the next one reads", async () => {
		const bus = new PluginHookBus();
		const seenTitles: string[] = [];
		bus.register("mutator", "beforeMetadataSave", ({ candidate: input }) => {
			Reflect.set(input, "title", "Mutated in place");

			return undefined;
		});
		bus.register("reader", "beforeMetadataSave", ({ candidate: input }) => {
			seenTitles.push(input.title);

			return undefined;
		});

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toEqual(candidate);
		expect(seenTitles).toEqual(["Original title"]);
	});

	test("does not freeze a plugin-owned result object", async () => {
		const bus = new PluginHookBus();
		const shared = { ...candidate, title: "Shared result" };
		bus.register("shared", "beforeMetadataSave", () => shared);

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toEqual(shared);

		Reflect.set(shared, "title", "Changed after the hook");
		expect(shared.title).toBe("Changed after the hook");
	});

	test("lists the hook points a plugin registered on without exposing its handlers", () => {
		const bus = new PluginHookBus();
		bus.register("parser", "beforeMediaRecognition", () => undefined);
		bus.register("parser", "beforeMetadataSave", () => undefined);
		bus.register("other", "beforeArtifactCreate", () => undefined);

		expect(bus.listHookNames("parser")).toEqual(["beforeMediaRecognition", "beforeMetadataSave"]);
		expect(bus.listHookNames("other")).toEqual(["beforeArtifactCreate"]);
		expect(bus.listHookNames("absent")).toEqual([]);
	});

	test("runs only the hooks registered for the named hook point", async () => {
		const bus = new PluginHookBus();
		bus.register("parser", "beforeMediaRecognition", ({ candidate: input }) => ({ ...input, title: input.title.replaceAll(".", " ") }));
		bus.register("metadata", "beforeMetadataSave", ({ candidate: input }) => ({ ...input, title: "Not a recognition" }));

		await expect(
			bus.run("beforeMediaRecognition", { type: "tv_show", title: "Example.Show", year: 2024, season: 1, episode: 2 }),
		).resolves.toEqual({ type: "tv_show", title: "Example Show", year: 2024, season: 1, episode: 2 });
	});
});

describe("plugin hook bus without transformations", () => {
	test("reports a hook point as handled only while a plugin is registered on it", () => {
		const bus = new PluginHookBus();
		expect(bus.hasHandlers("beforeUserLogin")).toBeFalse();

		const unsubscribe = bus.register("login-plugin", "beforeUserLogin", () => undefined);
		expect(bus.hasHandlers("beforeUserLogin")).toBeTrue();
		expect(bus.hasHandlers("beforeMetadataSave")).toBeFalse();

		unsubscribe();
		expect(bus.hasHandlers("beforeUserLogin")).toBeFalse();
	});

	test("returns the candidate itself when no hook is registered", async () => {
		const bus = new PluginHookBus();

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toBe(candidate);
	});

	test("returns the candidate itself when the only hook returns nothing", async () => {
		const bus = new PluginHookBus();
		bus.register("solo", "beforeMetadataSave", () => undefined);

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toBe(candidate);
	});

	test("does not expose the caller's plugin request context to hook handlers", async () => {
		const bus = new PluginHookBus();
		const contextsSeen: Array<string | undefined> = [];
		bus.register("other-plugin", "beforeMetadataSave", async () => {
			await Promise.resolve();
			contextsSeen.push(currentPluginRequestContext()?.pluginId);

			return undefined;
		});
		const routeContext: PluginRequestContext = {
			pluginId: "org.reelvault.route-a",
			user: { id: "user-1", role: "user" },
			profileId: "profile-1",
			isPublic: false,
		};

		const result = await runWithPluginRequestContext(routeContext, () => bus.run("beforeMetadataSave", candidate));

		expect(result).toEqual(candidate);
		expect(contextsSeen).toEqual([undefined]);
	});
});

describe("plugin hook bus chained transformations", () => {
	test("runs both hooks of one plugin in registration order", async () => {
		const bus = new PluginHookBus();
		bus.register("solo", "beforeMetadataSave", ({ candidate: input }) => ({ ...input, title: `${input.title} A` }));
		bus.register("solo", "beforeMetadataSave", ({ candidate: input }) => ({ ...input, overview: `${input.title} overview` }));

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toEqual({
			...candidate,
			title: "Original title A",
			overview: "Original title A overview",
		});
	});

	test("runs one plugin's hooks together before the next plugin's hooks", async () => {
		const bus = new PluginHookBus();
		bus.register("plugin-a", "beforeMetadataSave", ({ candidate: input }) => ({ ...input, title: `${input.title} a1` }));
		bus.register("plugin-b", "beforeMetadataSave", ({ candidate: input }) => ({ ...input, overview: `${input.overview ?? ""} b1` }));
		bus.register("plugin-a", "beforeMetadataSave", ({ candidate: input }) => ({ ...input, overview: `${input.title} a2` }));

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toEqual({
			...candidate,
			title: "Original title a1",
			overview: "Original title a1 a2 b1",
		});
	});

	test("keeps the first hook's own result when a later hook returns nothing", async () => {
		const bus = new PluginHookBus();
		const shared = { ...candidate, title: "From first hook" };
		const seenTitles: string[] = [];
		bus.register("first", "beforeMetadataSave", () => shared);
		bus.register("second", "beforeMetadataSave", ({ candidate: input }) => {
			seenTitles.push(input.title);

			return undefined;
		});

		const result = await bus.run("beforeMetadataSave", candidate);
		expect(result).toEqual({ ...candidate, title: "From first hook" });
		expect(seenTitles).toEqual(["From first hook"]);

		// The result is the first hook's own object, so its owner's later
		// mutation is visible through it; a frozen clone would not change.
		Reflect.set(shared, "title", "Changed by its owner");
		expect(result.title).toBe("Changed by its owner");
	});
});

describe("plugin hook bus settled results", () => {
	test("returns the only hook's own result object to the caller", async () => {
		const bus = new PluginHookBus();
		const shared = { ...candidate, title: "Shared result" };
		bus.register("shared", "beforeMetadataSave", () => shared);

		const result = await bus.run("beforeMetadataSave", candidate);
		expect(result).toEqual({ ...candidate, title: "Shared result" });

		// The caller receives the hook's own object, so the owner's later
		// mutation is visible through the result; a clone would not change.
		Reflect.set(shared, "title", "Changed after the hook");
		expect(result.title).toBe("Changed after the hook");
	});

	test("returns a frozen copy instead of the first hook's object when a later hook echoes its input", async () => {
		const bus = new PluginHookBus();
		const shared = { ...candidate, title: "From first hook" };
		bus.register("first", "beforeMetadataSave", () => shared);
		bus.register("second", "beforeMetadataSave", ({ candidate: input }) => input);

		const result = await bus.run("beforeMetadataSave", candidate);
		expect(result).toEqual({ ...candidate, title: "From first hook" });
		expect(Object.isFrozen(result)).toBeTrue();

		Reflect.set(shared, "title", "Changed by its owner");
		expect(result.title).toBe("From first hook");
	});

	test("names the plugin whose second hook rejects the chain", async () => {
		const bus = new PluginHookBus();
		bus.register("solo", "beforeMetadataSave", () => undefined);
		bus.register("solo", "beforeMetadataSave", () => rejectPluginHook("blocked by solo policy"));

		const failure: unknown = await bus.run("beforeMetadataSave", candidate).catch((error: unknown) => error);

		if (!(failure instanceof DomainError)) throw new Error("Expected a DomainError");
		expect(failure).toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
			params: { hook: "beforeMetadataSave", plugin: "solo" },
		});
		expect(failure.cause).toBeInstanceOf(PluginHookRejection);
	});

	test("returns the candidate itself when the only hook times out", async () => {
		const bus = new PluginHookBus(1);
		bus.register(
			"timed-out",
			"beforeMetadataSave",
			() =>
				new Promise<never>(() => {
					// Never settles — the hook is expected to time out.
				}),
		);

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toBe(candidate);
	});
});

function registerTitleMutator(bus: PluginHookBus, pluginId: string): void {
	bus.register(pluginId, "beforeMetadataSave", ({ candidate: input }) => {
		Reflect.set(input, "title", "Mutated in place");

		return undefined;
	});
}

function registerTitleReader(bus: PluginHookBus, pluginId: string, seenTitles: string[]): void {
	bus.register(pluginId, "beforeMetadataSave", ({ candidate: input }) => {
		seenTitles.push(input.title);

		return undefined;
	});
}

describe("plugin hook bus frozen inputs", () => {
	test("a hook returning its frozen input leaves the next hook reading the original candidate", async () => {
		const bus = new PluginHookBus();
		const seenTitles: string[] = [];
		bus.register("echo", "beforeMetadataSave", ({ candidate: input }) => input);
		registerTitleMutator(bus, "mutator");
		registerTitleReader(bus, "reader", seenTitles);

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toEqual(candidate);
		expect(seenTitles).toEqual(["Original title"]);
		expect(candidate.title).toBe("Original title");
	});

	test("a replacement from one hook becomes the next hook's frozen input without freezing the plugin's object", async () => {
		const bus = new PluginHookBus();
		const shared = { ...candidate, title: "From first hook" };
		const seenTitles: string[] = [];
		bus.register("first", "beforeMetadataSave", () => shared);
		registerTitleReader(bus, "reader", seenTitles);
		registerTitleMutator(bus, "mutator");

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toEqual({ ...candidate, title: "From first hook" });
		expect(seenTitles).toEqual(["From first hook"]);
		expect(candidate.title).toBe("Original title");

		Reflect.set(shared, "title", "Changed by its owner");
		expect(shared.title).toBe("Changed by its owner");
	});
});

function acceptedHookChanges(original: object, changed: object, mutableFields: readonly string[]): string {
	assertHookChangesAllowed("beforeSeek", original, changed, mutableFields);

	return "accepted";
}

describe("assertHookChangesAllowed", () => {
	test("an identity hook result skips the key-set scan", () => {
		// The skipped scan is the invariant under test, so counting the proxy's
		// ownKeys reads observes it directly: two Object.keys calls would count 2.
		let keyScans = 0;
		const counted = new Proxy(
			{ sessionId: "session-1", position: 42 },
			{
				ownKeys(target) {
					keyScans += 1;

					return Reflect.ownKeys(target);
				},
			},
		);

		assertHookChangesAllowed("beforeSeek", counted, counted, ["position"]);

		expect(keyScans).toBe(0);
	});

	test("a hook result that changes a forbidden field is refused", async () => {
		const bus = new PluginHookBus();
		bus.register("forbidden", "beforeSeek", ({ candidate: input }) => ({ ...input, sessionId: "other-session" }));
		const original = { sessionId: "session-1", position: 42 };
		const changed = await bus.run("beforeSeek", original);

		expect(() => assertHookChangesAllowed("beforeSeek", original, changed, ["position"])).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.hook_candidate_invalid",
				params: { hook: "beforeSeek", field: "sessionId" },
			}),
		);
	});

	test("a hook result that changes only a mutable field is allowed", () => {
		expect(acceptedHookChanges({ sessionId: "session-1", position: 42 }, { sessionId: "session-1", position: 99 }, ["position"])).toBe(
			"accepted",
		);
	});

	test("a hook result that only reorders fields is allowed", () => {
		expect(acceptedHookChanges({ sessionId: "session-1", position: 42 }, { position: 42, sessionId: "session-1" }, ["position"])).toBe(
			"accepted",
		);
	});

	test("reports the first original field when two forbidden fields change in a reordered hook result", () => {
		expect(() =>
			assertHookChangesAllowed(
				"beforeSeek",
				{ sessionId: "session-1", position: 42, userId: "user-1" },
				{ userId: "user-2", position: 42, sessionId: "session-2" },
				["position"],
			),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.hook_candidate_invalid",
				params: { hook: "beforeSeek", field: "sessionId" },
			}),
		);
	});
});

describe("assertHookChangesAllowed added fields", () => {
	test("a hook result that adds a forbidden field is refused", () => {
		expect(() =>
			assertHookChangesAllowed(
				"beforeSeek",
				{ sessionId: "session-1", position: 42 },
				{ sessionId: "session-1", position: 99, deviceId: "device-1" },
				["position"],
			),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.hook_candidate_invalid",
				params: { hook: "beforeSeek", field: "deviceId" },
			}),
		);
	});

	test("a hook result that adds a mutable field is allowed", () => {
		expect(
			acceptedHookChanges({ sessionId: "session-1", position: 42 }, { sessionId: "session-1", position: 42, deviceId: "device-1" }, [
				"position",
				"deviceId",
			]),
		).toBe("accepted");
	});

	test("a hook result that adds a forbidden field set to undefined is allowed", () => {
		expect(
			acceptedHookChanges({ sessionId: "session-1", position: 42 }, { sessionId: "session-1", position: 42, deviceId: undefined }, [
				"position",
			]),
		).toBe("accepted");
	});

	test("reports the first added field when a hook result adds two forbidden fields", () => {
		expect(() =>
			assertHookChangesAllowed(
				"beforeSeek",
				{ sessionId: "session-1", position: 42 },
				{ sessionId: "session-1", position: 42, deviceId: "device-1", userId: "user-1" },
				["position"],
			),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.hook_candidate_invalid",
				params: { hook: "beforeSeek", field: "deviceId" },
			}),
		);
	});

	test("reports a changed original field before an added forbidden field", () => {
		expect(() =>
			assertHookChangesAllowed(
				"beforeSeek",
				{ sessionId: "session-1", position: 42 },
				{ sessionId: "session-2", position: 42, deviceId: "device-1" },
				["position"],
			),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.hook_candidate_invalid",
				params: { hook: "beforeSeek", field: "sessionId" },
			}),
		);
	});
});

describe("assertHookChangesAllowed removed and nested fields", () => {
	test("a hook result that removes a forbidden field is refused", () => {
		expect(() => assertHookChangesAllowed("beforeSeek", { sessionId: "session-1", position: 42 }, { position: 99 }, ["position"])).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.hook_candidate_invalid",
				params: { hook: "beforeSeek", field: "sessionId" },
			}),
		);
	});

	test("a hook result that removes a forbidden field holding undefined is allowed", () => {
		expect(
			acceptedHookChanges({ sessionId: "session-1", position: 42, deviceId: undefined }, { sessionId: "session-1", position: 99 }, [
				"position",
			]),
		).toBe("accepted");
	});

	test("reports the top-level field when a nested forbidden value changes", () => {
		expect(() =>
			assertHookChangesAllowed(
				"beforeSeek",
				{ identity: { provider: "tmdb", externalId: "123" }, position: 42 },
				{ identity: { provider: "tmdb", externalId: "999" }, position: 42 },
				["position"],
			),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.hook_candidate_invalid",
				params: { hook: "beforeSeek", field: "identity" },
			}),
		);
	});
});

/** A value that is thenable without being a Promise instance: an intentional fixture for the foreign-thenable path. */
function foreignThenable<T>(settle: (onFulfilled: (value: T) => void, onRejected: (reason: unknown) => void) => void): PromiseLike<T> {
	const thenable: unknown = new Proxy(
		{},
		{
			get: (_target, property) => (property === "then" ? settle : undefined),
		},
	);

	return thenable as PromiseLike<T>;
}

describe("plugin hook bus thenable results", () => {
	test("applies a replacement a hook returns through a foreign thenable", async () => {
		const bus = new PluginHookBus();
		const transformed = { ...candidate, title: "Thenable title" };
		bus.register(
			"thenable",
			"beforeMetadataSave",
			() => foreignThenable((onFulfilled) => onFulfilled(transformed)) as unknown as Promise<typeof transformed>,
		);

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toEqual({ ...candidate, title: "Thenable title" });
	});

	test("times out a hook whose thenable never settles and applies the next hook", async () => {
		const bus = new PluginHookBus(20);
		bus.register("never", "beforeMetadataSave", () => foreignThenable(() => undefined) as unknown as Promise<typeof candidate>);
		bus.register("later", "beforeMetadataSave", ({ candidate: input }) => ({ ...input, title: "Recovered title" }));

		await expect(bus.run("beforeMetadataSave", candidate)).resolves.toEqual({ ...candidate, title: "Recovered title" });
	});
});
