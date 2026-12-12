import { describe, expect, test } from "bun:test";
import { PluginHookRejection, rejectPluginHook } from "@reelvault/sdk/plugin";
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
});
