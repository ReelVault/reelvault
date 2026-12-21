import { expect, test } from "bun:test";

import type { UniversalSearchResponse } from "@reelvault/sdk/common";
import { PluginOperationRejection, rejectPluginOperation, type SearchOperationInput } from "@reelvault/sdk/plugin";

import {
	currentPluginRequestContext,
	type PluginRequestContext,
	runWithPluginRequestContext,
} from "@/plugins/lifecycle/host/plugin-request-context.store";
import { DomainError } from "@/utils/errors/domain.errors";

import { PluginOperationBus } from "./plugin.operations";

const input: SearchOperationInput = { q: "matrix", types: ["movie"], page: 1, limit: 20 };
const output: UniversalSearchResponse = {
	data: [{ type: "movie", id: "m-1", title: "Original" }],
	page: 1,
	limit: 20,
	total: 1,
	totalPages: 1,
	hasMore: false,
};

const core = async (value: SearchOperationInput): Promise<UniversalSearchResponse> => ({
	data: [{ type: "movie", id: "m-1", title: value.q }],
	page: 1,
	limit: 20,
	total: 1,
	totalPages: 1,
	hasMore: false,
});

function clock(start = 0): { now: () => number; advance: (ms: number) => void } {
	let current = start;

	return {
		now: () => current,
		advance: (ms: number) => {
			current += ms;
		},
	};
}

test("applies before handlers by priority so each sees the previous transformation", async () => {
	const bus = new PluginOperationBus();
	bus.register({
		pluginId: "lower",
		id: "search.query",
		phase: "before",
		priority: 20,
		handler: (value) => ({ ...value, q: `${value.q}:lower` }),
	});
	bus.register({
		pluginId: "higher",
		id: "search.query",
		phase: "before",
		priority: 10,
		handler: (value) => ({ ...value, q: `higher:${value.q}` }),
	});
	const queries: string[] = [];

	await bus.run("search.query", input, async (value) => {
		queries.push(value.q);

		return await core(value);
	});

	expect(queries).toEqual(["higher:matrix:lower"]);
});

test("breaks equal priorities by plugin id", async () => {
	const bus = new PluginOperationBus();
	bus.register({
		pluginId: "z-plugin",
		id: "search.query",
		phase: "before",
		priority: 10,
		handler: (value) => ({ ...value, q: `z:${value.q}` }),
	});
	bus.register({
		pluginId: "a-plugin",
		id: "search.query",
		phase: "before",
		priority: 10,
		handler: (value) => ({ ...value, q: `a:${value.q}` }),
	});
	const queries: string[] = [];

	await bus.run("search.query", input, async (value) => {
		queries.push(value.q);

		return await core(value);
	});

	expect(queries).toEqual(["z:a:matrix"]);
});

test("applies after handlers in reverse priority order", async () => {
	const bus = new PluginOperationBus();
	bus.register({
		pluginId: "lower",
		id: "search.query",
		phase: "after",
		priority: 20,
		handler: (_value, result) => ({
			...result,
			data: result.data.map((hit) => ({ ...hit, title: `lower:${hit.title}` })),
		}),
	});
	bus.register({
		pluginId: "higher",
		id: "search.query",
		phase: "after",
		priority: 10,
		handler: (_value, result) => ({
			...result,
			data: result.data.map((hit) => ({ ...hit, title: `higher:${hit.title}` })),
		}),
	});

	const result = await bus.run("search.query", input, async () => await core(input));

	expect(result.data.map((hit) => hit.title)).toEqual(["higher:lower:matrix"]);
});

test("wraps execution with around handlers nested in reverse priority order", async () => {
	const bus = new PluginOperationBus();
	const order: string[] = [];
	bus.register({
		pluginId: "outer",
		id: "search.query",
		phase: "around",
		priority: 10,
		handler: async (value, next) => {
			order.push(`outer:${value.q}`);
			const result = await next();

			return { ...result, total: (result.total ?? 0) + 1 };
		},
	});
	bus.register({
		pluginId: "inner",
		id: "search.query",
		phase: "around",
		priority: 20,
		handler: async (value, next) => {
			order.push(`inner:${value.q}`);
			const result = await next();

			return { ...result, total: (result.total ?? 0) + 10 };
		},
	});

	const result = await bus.run("search.query", input, () => {
		order.push("core");

		return Promise.resolve(output);
	});

	expect(order).toEqual(["inner:matrix", "outer:matrix", "core"]);
	expect(result.total).toBe(12);
});

test("hands handlers frozen clones so a plugin cannot change the caller's objects", async () => {
	const bus = new PluginOperationBus();
	const originalInput: SearchOperationInput = { q: "matrix", types: ["movie"] };
	const originalOutput: UniversalSearchResponse = { ...output };
	const seenQueries: string[] = [];
	bus.register({
		pluginId: "mutator",
		id: "search.query",
		phase: "before",
		handler: (value) => {
			Reflect.set(value, "q", "mutated");

			return undefined;
		},
	});
	bus.register({
		pluginId: "reader",
		id: "search.query",
		phase: "before",
		handler: (value) => {
			seenQueries.push(value.q);

			return undefined;
		},
	});
	bus.register({
		pluginId: "output-mutator",
		id: "search.query",
		phase: "after",
		handler: (_value, result) => {
			Reflect.set(result, "total", 99);

			return undefined;
		},
	});

	await bus.run("search.query", originalInput, async () => originalOutput);

	expect(originalInput.q).toBe("matrix");
	expect(originalOutput.total).toBe(1);
	expect(seenQueries).toEqual(["matrix"]);
});

function registerBeforeQueryObserver(bus: PluginOperationBus, pluginId: string, seenQueries: string[], mutate: boolean): void {
	bus.register({
		pluginId,
		id: "search.query",
		phase: "before",
		handler: (value) => {
			seenQueries.push(value.q);
			if (mutate) Reflect.set(value, "q", "mutated");

			return undefined;
		},
	});
}

function recordingCore(queries: string[]): (value: SearchOperationInput) => Promise<UniversalSearchResponse> {
	return async (value: SearchOperationInput) => {
		queries.push(value.q);

		return await core(value);
	};
}

test("a before replacement becomes the next handler's frozen input and cannot change the caller's input", async () => {
	const bus = new PluginOperationBus();
	const callerInput: SearchOperationInput = { q: "matrix", types: ["movie"] };
	const replacement: SearchOperationInput = { q: "replaced", types: ["movie"] };
	const seenQueries: string[] = [];
	const coreQueries: string[] = [];
	bus.register({
		pluginId: "first",
		id: "search.query",
		phase: "before",
		handler: () => replacement,
	});
	registerBeforeQueryObserver(bus, "second", seenQueries, true);

	await bus.run("search.query", callerInput, recordingCore(coreQueries));

	expect(seenQueries).toEqual(["replaced"]);
	expect(coreQueries).toEqual(["replaced"]);
	expect(callerInput.q).toBe("matrix");
	expect(replacement.q).toBe("replaced");
});

test("a before handler returning its frozen input leaves the next handler reading the original query", async () => {
	const bus = new PluginOperationBus();
	const seenQueries: string[] = [];
	const coreQueries: string[] = [];
	bus.register({
		pluginId: "echo",
		id: "search.query",
		phase: "before",
		handler: (value) => value,
	});
	registerBeforeQueryObserver(bus, "reader", seenQueries, false);

	await bus.run("search.query", input, recordingCore(coreQueries));

	expect(seenQueries).toEqual(["matrix"]);
	expect(coreQueries).toEqual(["matrix"]);
	expect(input.q).toBe("matrix");
});

test("a before handler returning its frozen input leaves the after handler reading that same frozen input", async () => {
	const bus = new PluginOperationBus();
	const callerInput: SearchOperationInput = { q: "matrix", types: ["movie"] };
	let beforeSeen: Readonly<SearchOperationInput> | undefined;
	let afterSeen: Readonly<SearchOperationInput> | undefined;
	bus.register({
		pluginId: "echo",
		id: "search.query",
		phase: "before",
		handler: (value) => {
			beforeSeen = value;

			return value;
		},
	});
	bus.register({
		pluginId: "after-reader",
		id: "search.query",
		phase: "after",
		handler: (value) => {
			afterSeen = value;

			return undefined;
		},
	});

	const result = await bus.run("search.query", callerInput, async (value) => {
		Reflect.set(value, "q", "core-mutated");

		return await core(value);
	});

	expect(beforeSeen?.q).toBe("matrix");
	expect(afterSeen?.q).toBe("matrix");
	expect(afterSeen).toBe(beforeSeen);
	expect(afterSeen).not.toBe(callerInput);
	expect(Object.isFrozen(afterSeen)).toBe(true);
	expect(Object.isFrozen(afterSeen?.types)).toBe(true);
	expect(callerInput.q).toBe("matrix");
	expect(result.data[0]?.title).toBe("matrix");
});

test("a transforming before handler leaves the after handler reading a fresh frozen clone of the transformed input", async () => {
	const bus = new PluginOperationBus();
	const callerInput: SearchOperationInput = { q: "matrix", types: ["movie"] };
	let transformed: SearchOperationInput | undefined;
	let secondBeforeSeen: Readonly<SearchOperationInput> | undefined;
	let afterSeen: Readonly<SearchOperationInput> | undefined;
	bus.register({
		pluginId: "first",
		id: "search.query",
		phase: "before",
		priority: 10,
		handler: (value) => {
			transformed = { ...value, q: "transformed" };

			return transformed;
		},
	});
	bus.register({
		pluginId: "second",
		id: "search.query",
		phase: "before",
		priority: 20,
		handler: (value) => {
			secondBeforeSeen = value;

			return undefined;
		},
	});
	bus.register({
		pluginId: "after-reader",
		id: "search.query",
		phase: "after",
		handler: (value) => {
			afterSeen = value;

			return undefined;
		},
	});

	const result = await bus.run("search.query", callerInput, core);

	expect(secondBeforeSeen?.q).toBe("transformed");
	expect(afterSeen?.q).toBe("transformed");
	expect(afterSeen).not.toBe(transformed);
	expect(afterSeen).not.toBe(secondBeforeSeen);
	expect(afterSeen).not.toBe(callerInput);
	expect(Object.isFrozen(afterSeen)).toBe(true);
	expect(Object.isFrozen(afterSeen?.types)).toBe(true);
	expect(transformed?.q).toBe("transformed");
	expect(callerInput.q).toBe("matrix");
	expect(result.data[0]?.title).toBe("transformed");
});

test("an after replacement becomes the next handler's frozen output and cannot change the core output", async () => {
	const bus = new PluginOperationBus();
	const coreOutput: UniversalSearchResponse = { ...output };
	const replacement: UniversalSearchResponse = { ...output, total: 42 };
	const seenTotals: Array<number | null> = [];
	// After handlers run in reverse priority order, so the handler registered
	// with the higher priority value produces the replacement the other reads.
	bus.register({
		pluginId: "producer",
		id: "search.query",
		phase: "after",
		priority: 20,
		handler: () => replacement,
	});
	bus.register({
		pluginId: "reader",
		id: "search.query",
		phase: "after",
		priority: 10,
		handler: (_value, result) => {
			seenTotals.push(result.total);
			Reflect.set(result, "total", 99);

			return undefined;
		},
	});

	const result = await bus.run("search.query", input, async () => coreOutput);

	expect(seenTotals).toEqual([42]);
	expect(result.total).toBe(42);
	expect(coreOutput.total).toBe(1);
	expect(replacement.total).toBe(42);
});

test("an around handler cannot change the input core executes with", async () => {
	const bus = new PluginOperationBus();
	const callerInput: SearchOperationInput = { q: "matrix", types: ["movie"] };
	const seenQueries: string[] = [];
	const coreQueries: string[] = [];
	bus.register({
		pluginId: "mutator",
		id: "search.query",
		phase: "around",
		handler: async (value, next) => {
			seenQueries.push(value.q);
			Reflect.set(value, "q", "mutated");

			return await next();
		},
	});

	await bus.run("search.query", callerInput, recordingCore(coreQueries));

	expect(seenQueries).toEqual(["matrix"]);
	expect(coreQueries).toEqual(["matrix"]);
	expect(callerInput.q).toBe("matrix");
});

test("an operation with only after handlers passes the caller's input to core untouched", async () => {
	const bus = new PluginOperationBus();
	bus.register({ pluginId: "observer", id: "search.query", phase: "after", handler: () => undefined });

	const receivedInputs: SearchOperationInput[] = [];
	const result = await bus.run("search.query", input, (value) => {
		receivedInputs.push(value);

		return Promise.resolve(output);
	});

	expect(receivedInputs[0]).toBe(input);
	expect(result).toBe(output);
});

test("maps an explicit rejection to a forbidden error carrying operation, phase and plugin", async () => {
	const bus = new PluginOperationBus();
	bus.register({
		pluginId: "guard",
		id: "search.query",
		phase: "after",
		handler: () => rejectPluginOperation("blocked by policy"),
	});

	const failure: unknown = await bus.run("search.query", input, async () => output).catch((error: unknown) => error);
	if (!(failure instanceof DomainError)) throw new Error("Expected a DomainError");

	expect(failure).toMatchObject({
		category: "forbidden",
		code: "plugin.operation_rejected",
		params: { operation: "search.query", phase: "after", plugin: "guard" },
	});
	expect(failure.cause).toBeInstanceOf(PluginOperationRejection);
});

test("isolates a timed out handler and continues the chain", async () => {
	const bus = new PluginOperationBus(1);
	bus.register({
		pluginId: "slow",
		id: "search.query",
		phase: "before",
		handler: () =>
			new Promise<SearchOperationInput>(() => {
				// Never settles: the handler is expected to time out.
			}),
	});
	bus.register({
		pluginId: "healthy",
		id: "search.query",
		phase: "before",
		handler: (value) => ({ ...value, q: "recovered" }),
	});
	const queries: string[] = [];

	await bus.run("search.query", input, async (value) => {
		queries.push(value.q);

		return await core(value);
	});

	expect(queries).toEqual(["recovered"]);
});

test("isolates an ordinary handler failure without running core twice", async () => {
	const bus = new PluginOperationBus();
	let coreCalls = 0;
	bus.register({
		pluginId: "broken",
		id: "search.query",
		phase: "around",
		handler: () => {
			throw new Error("plugin failed");
		},
	});
	bus.register({
		pluginId: "healthy",
		id: "search.query",
		phase: "after",
		handler: (_value, result) => ({ ...result, total: 7 }),
	});

	const result = await bus.run("search.query", input, () => {
		coreCalls++;

		return Promise.resolve(output);
	});

	expect(coreCalls).toBe(1);
	expect(result.total).toBe(7);
});

test("does not expose the calling route's plugin request context to before, around, after or core", async () => {
	const bus = new PluginOperationBus();
	const routeContext: PluginRequestContext = {
		pluginId: "org.example.caller-route",
		user: { id: "user-1", role: "user" },
		profileId: "profile-1",
		isPublic: false,
	};
	const seen: Record<string, Array<string | undefined>> = { before: [], around: [], core: [], after: [] };
	const record = (phase: string) => {
		seen[phase]?.push(currentPluginRequestContext()?.pluginId);
	};
	bus.register({
		pluginId: "observer",
		id: "search.query",
		phase: "before",
		handler: async (_value) => {
			record("before");
			await Promise.resolve();
			record("before");

			return undefined;
		},
	});
	bus.register({
		pluginId: "observer",
		id: "search.query",
		phase: "around",
		handler: async (_value, next) => {
			record("around");
			const result = await next();
			record("around");

			return result;
		},
	});
	bus.register({
		pluginId: "observer",
		id: "search.query",
		phase: "after",
		handler: async () => {
			record("after");
			await Promise.resolve();
			record("after");

			return undefined;
		},
	});

	const contextAfterRun = await runWithPluginRequestContext(routeContext, async () => {
		await bus.run("search.query", input, async (value) => {
			record("core");

			return await core(value);
		});

		return currentPluginRequestContext()?.pluginId;
	});

	expect(seen).toEqual({
		before: [undefined, undefined],
		around: [undefined, undefined],
		core: [undefined],
		after: [undefined, undefined],
	});
	expect(contextAfterRun).toBe("org.example.caller-route");
});

test("refuses a second contribution from one plugin in the same phase", () => {
	const bus = new PluginOperationBus();
	bus.register({ pluginId: "duplicate", id: "search.query", phase: "before", handler: () => undefined });

	expect(() => bus.register({ pluginId: "duplicate", id: "search.query", phase: "before", handler: () => undefined })).toThrow(
		expect.objectContaining({ category: "conflict", code: "plugin.operation_duplicate" }),
	);
});

test("refuses a phase the operation does not expose", () => {
	const bus = new PluginOperationBus(1000, {
		"search.query": ["before"],
		"recommendations.rank": ["before", "around", "after"],
		"trending.rank": ["before", "around", "after"],
	});

	expect(() => bus.register({ pluginId: "policy", id: "search.query", phase: "after", handler: () => undefined })).toThrow(
		expect.objectContaining({
			category: "validation",
			code: "plugin.operation_phase_unsupported",
			params: { operation: "search.query", phase: "after" },
		}),
	);
});

test("refuses an unknown or inherited operation id with plugin.operation_phase_unsupported instead of a TypeError", () => {
	const bus = new PluginOperationBus();

	for (const id of ["not-an-operation", "__proto__", "constructor", "toString"]) {
		expect(() => bus.register({ pluginId: "policy", id: id as never, phase: "before", handler: () => undefined })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.operation_phase_unsupported",
				params: { operation: id, phase: "before" },
			}),
		);
	}
	expect(bus.has("search.query")).toBe(false);
});

test("reports no handlers for an unknown or inherited operation id", () => {
	const bus = new PluginOperationBus();

	for (const id of ["not-an-operation", "__proto__", "constructor", "toString"]) {
		expect(bus.has(id as never)).toBe(false);
	}
});

test("reports no phase handlers for an unknown or inherited operation id", () => {
	const bus = new PluginOperationBus();

	for (const id of ["not-an-operation", "__proto__", "constructor", "toString"]) {
		for (const phase of ["before", "around", "after"] as const) {
			expect(bus.hasPhase(id as never, phase)).toBe(false);
		}
	}
});

test("refuses to run an unknown or inherited operation id instead of running core", async () => {
	const bus = new PluginOperationBus();
	let coreCalls = 0;
	const execute = (_value: SearchOperationInput): Promise<UniversalSearchResponse> => {
		coreCalls++;

		return Promise.resolve(output);
	};

	for (const id of ["not-an-operation", "__proto__", "constructor", "toString"]) {
		await expect(bus.run(id as never, input as never, execute as never)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.operation_phase_unsupported",
			params: { operation: id },
		});
	}

	expect(coreCalls).toBe(0);
});

test("caps one phase at sixteen contributions", () => {
	const bus = new PluginOperationBus();
	for (let index = 0; index < 16; index++) {
		bus.register({ pluginId: `plugin-${index}`, id: "search.query", phase: "before", handler: () => undefined });
	}

	expect(() => bus.register({ pluginId: "plugin-16", id: "search.query", phase: "before", handler: () => undefined })).toThrow(
		expect.objectContaining({ code: "plugin.operation_limit", params: { operation: "search.query", phase: "before", max: 16 } }),
	);
});

test("offPlugin removes every phase contribution of that plugin", async () => {
	const bus = new PluginOperationBus();
	bus.register({
		pluginId: "leaving",
		id: "search.query",
		phase: "before",
		handler: (value) => ({ ...value, q: "leaving" }),
	});
	bus.register({ pluginId: "leaving", id: "search.query", phase: "around", handler: async (_value, next) => await next() });
	bus.register({ pluginId: "leaving", id: "search.query", phase: "after", handler: (_value, result) => ({ ...result, total: 99 }) });
	bus.register({
		pluginId: "staying",
		id: "search.query",
		phase: "before",
		handler: (value) => ({ ...value, q: "staying" }),
	});

	bus.offPlugin("leaving");

	expect(bus.hasPhase("search.query", "around")).toBe(false);
	expect(bus.hasPhase("search.query", "after")).toBe(false);
	const queries: string[] = [];
	const result = await bus.run("search.query", input, (value) => {
		queries.push(value.q);

		return Promise.resolve(output);
	});
	expect(queries).toEqual(["staying"]);
	expect(result.total).toBe(1);
});

test("runs the core untouched when no plugin registered for the operation", async () => {
	const bus = new PluginOperationBus();
	expect(bus.has("search.query")).toBe(false);
	expect(bus.hasPhase("search.query", "before")).toBe(false);

	let received: SearchOperationInput | undefined;
	const result = await bus.run("search.query", input, (value) => {
		received = value;

		return Promise.resolve(output);
	});

	expect(received).toBe(input);
	expect(result).toBe(output);
});

test("refuses a nested run of the same operation while a handler is executing", async () => {
	const bus = new PluginOperationBus();
	let nested: Promise<UniversalSearchResponse> | undefined;
	bus.register({
		pluginId: "recursive",
		id: "search.query",
		phase: "before",
		handler: () => {
			nested = bus.run("search.query", input, () => Promise.resolve(output));

			return undefined;
		},
	});
	let coreCalls = 0;

	await bus.run("search.query", input, () => {
		coreCalls++;

		return Promise.resolve(output);
	});
	if (!nested) throw new Error("The nested run was not started");

	await expect(nested).rejects.toMatchObject({ category: "conflict", code: "plugin.operation_reentrant" });
	expect(coreCalls).toBe(1);
});

test("runs two concurrent calls of the same operation and both handlers execute", async () => {
	const bus = new PluginOperationBus();
	const started: string[] = [];
	bus.register({
		pluginId: "concurrent",
		id: "search.query",
		phase: "before",
		handler: async (value) => {
			started.push(value.q);
			await Promise.resolve();
			started.push(`${value.q}:resumed`);

			return { ...value, q: `${value.q}:handled` };
		},
	});

	const [first, second] = await Promise.all([
		bus.run("search.query", { ...input, q: "first" }, core),
		bus.run("search.query", { ...input, q: "second" }, core),
	]);

	expect(started.toSorted((left, right) => left.localeCompare(right))).toEqual(["first", "first:resumed", "second", "second:resumed"]);
	expect([first.data[0]?.title, second.data[0]?.title]).toEqual(["first:handled", "second:handled"]);
});

test("five failures open the circuit and later calls skip the handler while core succeeds", async () => {
	const time = clock();
	const bus = new PluginOperationBus(1000, undefined, { now: time.now });
	let handlerCalls = 0;
	let coreCalls = 0;
	bus.register({
		pluginId: "flaky",
		id: "search.query",
		phase: "before",
		handler: () => {
			handlerCalls++;
			throw new Error("plugin failed");
		},
	});

	const runCore = (): Promise<UniversalSearchResponse> => {
		coreCalls++;

		return Promise.resolve(output);
	};
	for (let attempt = 0; attempt < 5; attempt++) {
		const result = await bus.run("search.query", input, runCore);
		expect(result).toBe(output);
	}

	const result = await bus.run("search.query", input, () => {
		coreCalls++;

		return Promise.resolve(output);
	});

	expect(handlerCalls).toBe(5);
	expect(coreCalls).toBe(6);
	expect(result).toBe(output);
	expect(bus.getStats()).toEqual([
		{ pluginId: "flaky", operation: "search.query", phase: "before", failures: 5, lastFailureAt: 0, circuitState: "open", skipped: 1 },
	]);
});

test("a rejected operation does not count as a failure", async () => {
	const bus = new PluginOperationBus(1000, undefined, { failureThreshold: 2 });
	let healthyCalls = 0;
	bus.register({
		pluginId: "healthy",
		id: "search.query",
		phase: "before",
		handler: (value) => {
			healthyCalls++;

			return { ...value, q: "kept" };
		},
	});
	bus.register({ pluginId: "guard", id: "search.query", phase: "after", handler: () => rejectPluginOperation("blocked by policy") });

	for (let attempt = 0; attempt < 5; attempt++) {
		const failure: unknown = await bus.run("search.query", input, async () => output).catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "plugin.operation_rejected", params: { plugin: "guard" } });
	}

	expect(healthyCalls).toBe(5);
	expect(bus.getStats()).toEqual([]);
});

test("a downstream rejection is not counted against an around plugin", async () => {
	const bus = new PluginOperationBus(1000, undefined, { failureThreshold: 1 });
	bus.register({ pluginId: "blocker", id: "search.query", phase: "around", handler: () => rejectPluginOperation("blocked") });
	bus.register({ pluginId: "wrapper", id: "search.query", phase: "around", handler: async (_value, next) => await next() });

	const failure: unknown = await bus.run("search.query", input, async () => output).catch((error: unknown) => error);

	expect(failure).toMatchObject({ code: "plugin.operation_rejected", params: { plugin: "blocker" } });
	expect(bus.getStats()).toEqual([]);
});

test("a cooldown allows one probe whose failure reopens the circuit", async () => {
	const time = clock();
	const bus = new PluginOperationBus(1000, undefined, { failureThreshold: 2, cooldownMs: 1000, now: time.now });
	let handlerCalls = 0;
	const fail = true;
	bus.register({
		pluginId: "flaky",
		id: "search.query",
		phase: "before",
		handler: () => {
			handlerCalls++;
			if (fail) throw new Error("plugin failed");

			return undefined;
		},
	});

	for (let attempt = 0; attempt < 2; attempt++) await bus.run("search.query", input, async () => output);
	expect(bus.getStats()).toMatchObject([{ failures: 2, circuitState: "open", skipped: 0, lastFailureAt: 0 }]);

	time.advance(999);
	await bus.run("search.query", input, async () => output);
	expect(handlerCalls).toBe(2);
	expect(bus.getStats()).toMatchObject([{ circuitState: "open", skipped: 1 }]);

	time.advance(1);
	await bus.run("search.query", input, async () => output);
	expect(handlerCalls).toBe(3);
	expect(bus.getStats()).toMatchObject([{ circuitState: "open", skipped: 1, lastFailureAt: 1000 }]);
});

test("a successful probe closes the circuit and clears its failures", async () => {
	const time = clock();
	const bus = new PluginOperationBus(1000, undefined, { failureThreshold: 2, cooldownMs: 1000, now: time.now });
	let handlerCalls = 0;
	let fail = true;
	bus.register({
		pluginId: "flaky",
		id: "search.query",
		phase: "before",
		handler: () => {
			handlerCalls++;
			if (fail) throw new Error("plugin failed");

			return undefined;
		},
	});

	await bus.run("search.query", input, async () => output);
	await bus.run("search.query", input, async () => output);
	expect(bus.getStats()).toMatchObject([{ circuitState: "open", failures: 2 }]);

	time.advance(1000);
	fail = false;
	await bus.run("search.query", input, async () => output);
	expect(handlerCalls).toBe(3);
	expect(bus.getStats()).toMatchObject([{ circuitState: "closed", failures: 0, skipped: 0, lastFailureAt: 0 }]);

	await bus.run("search.query", input, async () => output);
	expect(handlerCalls).toBe(4);
});

test("a failed probe reopens the circuit and skips the plugin's other phase", async () => {
	const time = clock();
	const bus = new PluginOperationBus(1000, undefined, { failureThreshold: 2, cooldownMs: 1000, now: time.now });
	let aroundCalls = 0;
	let afterCalls = 0;
	bus.register({
		pluginId: "flaky",
		id: "search.query",
		phase: "around",
		handler: (_value, _next) => {
			aroundCalls++;
			throw new Error("plugin failed");
		},
	});
	bus.register({
		pluginId: "flaky",
		id: "search.query",
		phase: "after",
		handler: () => {
			afterCalls++;

			return undefined;
		},
	});

	await bus.run("search.query", input, async () => output);
	await bus.run("search.query", input, async () => output);
	expect(bus.getStats()).toMatchObject([
		{ circuitState: "open", phase: "around", failures: 2 },
		{ circuitState: "open", phase: "after", skipped: 1 },
	]);

	time.advance(1000);
	const result = await bus.run("search.query", input, async () => output);

	expect(result).toBe(output);
	expect(aroundCalls).toBe(3);
	expect(afterCalls).toBe(1);
	expect(bus.getStats()).toEqual([
		{ pluginId: "flaky", operation: "search.query", phase: "around", failures: 2, lastFailureAt: 1000, circuitState: "open", skipped: 0 },
		{ pluginId: "flaky", operation: "search.query", phase: "after", failures: 0, lastFailureAt: null, circuitState: "open", skipped: 2 },
	]);
});

test("offPlugin clears failure stats and circuit state", async () => {
	const bus = new PluginOperationBus(1000, undefined, { failureThreshold: 1 });
	bus.register({
		pluginId: "leaving",
		id: "search.query",
		phase: "before",
		handler: () => {
			throw new Error("plugin failed");
		},
	});
	bus.register({
		pluginId: "staying",
		id: "search.query",
		phase: "before",
		handler: (value) => ({ ...value, q: "staying" }),
	});

	await bus.run("search.query", input, async () => output);
	expect(bus.getStats()).toMatchObject([{ pluginId: "leaving", circuitState: "open" }]);

	bus.offPlugin("leaving");

	expect(bus.getStats()).toEqual([]);
	expect(bus.hasPhase("search.query", "before")).toBe(true);
	const result = await bus.run("search.query", input, core);
	expect(result.data[0]?.title).toBe("staying");
});

test("getStats reports one entry per phase with the pair's circuit state", async () => {
	const time = clock();
	const bus = new PluginOperationBus(1000, undefined, { failureThreshold: 10, now: time.now });
	const fail = () => {
		throw new Error("plugin failed");
	};
	bus.register({ pluginId: "flaky", id: "search.query", phase: "before", handler: fail });
	bus.register({ pluginId: "flaky", id: "search.query", phase: "after", handler: fail });

	await bus.run("search.query", input, async () => output);
	await bus.run("search.query", input, async () => output);

	expect(bus.getStats()).toEqual([
		{ pluginId: "flaky", operation: "search.query", phase: "before", failures: 2, lastFailureAt: 0, circuitState: "closed", skipped: 0 },
		{ pluginId: "flaky", operation: "search.query", phase: "after", failures: 2, lastFailureAt: 0, circuitState: "closed", skipped: 0 },
	]);
});

test("the tracked-pair cap prunes the oldest pair and failures expire with the window", async () => {
	const time = clock();
	const bus = new PluginOperationBus(1000, undefined, { maxTrackedPairs: 2, now: time.now });
	const fail = () => {
		throw new Error("plugin failed");
	};
	bus.register({ pluginId: "first", id: "search.query", phase: "before", handler: fail });
	bus.register({ pluginId: "second", id: "search.query", phase: "before", handler: fail });

	await bus.run("search.query", input, async () => output);
	await bus.run("search.query", input, async () => output);
	expect(bus.getStats().map((entry) => entry.pluginId)).toEqual(["first", "second"]);

	bus.register({ pluginId: "third", id: "search.query", phase: "before", handler: fail });
	await bus.run("search.query", input, async () => output);
	expect(bus.getStats()).toEqual([
		{ pluginId: "second", operation: "search.query", phase: "before", failures: 3, lastFailureAt: 0, circuitState: "closed", skipped: 0 },
		{ pluginId: "third", operation: "search.query", phase: "before", failures: 1, lastFailureAt: 0, circuitState: "closed", skipped: 0 },
	]);

	time.advance(60_001);
	expect(bus.getStats().map((entry) => entry.failures)).toEqual([0, 0]);
});

test("resetCircuit clears the circuit and lets the handler run again", async () => {
	const bus = new PluginOperationBus(1000, undefined, { failureThreshold: 1 });
	let handlerCalls = 0;
	bus.register({
		pluginId: "flaky",
		id: "search.query",
		phase: "before",
		handler: () => {
			handlerCalls++;
			throw new Error("plugin failed");
		},
	});

	await bus.run("search.query", input, async () => output);
	await bus.run("search.query", input, async () => output);
	expect(handlerCalls).toBe(1);
	expect(bus.getStats()).toMatchObject([{ circuitState: "open", skipped: 1 }]);

	bus.resetCircuit("flaky", "search.query");

	expect(bus.getStats()).toEqual([]);
	await bus.run("search.query", input, async () => output);
	expect(handlerCalls).toBe(2);
	expect(bus.getStats()).toMatchObject([{ circuitState: "open", skipped: 0 }]);
});
