import { describe, expect, test } from "bun:test";
import type { PluginCapabilityName, PluginManifest } from "@reelvault/sdk/plugin";
import { type PluginLoadNode, planPluginLoads } from "./plugin-loader.graph";

function manifest(
	id: string,
	options: {
		dependencies?: Array<{ id: string; version: string; optional?: boolean }>;
		conflictsWith?: string[];
	} = {},
): PluginManifest {
	return {
		id,
		name: id,
		version: "1.0.0",
		entry: "./index.mjs",
		capabilities: ["eventHandler"] as PluginCapabilityName[],
		...(options.dependencies ? { dependencies: options.dependencies } : {}),
		...(options.conflictsWith ? { conflictsWith: options.conflictsWith } : {}),
	};
}

function nodes(...manifests: PluginManifest[]): PluginLoadNode[] {
	return manifests.map((entry) => ({ name: entry.id, manifest: entry }));
}

function codes(plan: ReturnType<typeof planPluginLoads>): Record<string, string> {
	return Object.fromEntries(plan.blocked.map((entry) => [entry.id, entry.error.code]));
}

describe("plugin load dependency graph", () => {
	test("orders a dependency chain bottom-up", () => {
		const plan = planPluginLoads(
			nodes(
				manifest("a", { dependencies: [{ id: "b", version: "1.0.0" }] }),
				manifest("b", { dependencies: [{ id: "c", version: "1.0.0" }] }),
				manifest("c"),
			),
		);

		expect(plan.batches).toEqual([["c"], ["b"], ["a"]]);
		expect(plan.blocked).toEqual([]);
	});

	test("keeps independent branches of a diamond in one batch", () => {
		const plan = planPluginLoads(
			nodes(
				manifest("d", {
					dependencies: [
						{ id: "b", version: "1.0.0" },
						{ id: "c", version: "1.0.0" },
					],
				}),
				manifest("b", { dependencies: [{ id: "a", version: "1.0.0" }] }),
				manifest("c", { dependencies: [{ id: "a", version: "1.0.0" }] }),
				manifest("a"),
			),
		);

		expect(plan.batches).toEqual([["a"], ["b", "c"], ["d"]]);
	});

	test("optional dependencies only order when present", () => {
		const withAbsent = planPluginLoads(nodes(manifest("a", { dependencies: [{ id: "ghost", version: "1.0.0", optional: true }] })));
		expect(withAbsent.batches).toEqual([["a"]]);
		expect(withAbsent.blocked).toEqual([]);

		const withPresent = planPluginLoads(
			nodes(manifest("a", { dependencies: [{ id: "b", version: "1.0.0", optional: true }] }), manifest("b")),
		);
		expect(withPresent.batches).toEqual([["b"], ["a"]]);
	});

	test("a missing required dependency blocks the dependent", () => {
		const plan = planPluginLoads(nodes(manifest("a", { dependencies: [{ id: "ghost", version: "1.0.0" }] }), manifest("independent")));

		expect(codes(plan)).toEqual({ a: "plugin.dependency_missing" });
		expect(plan.batches).toEqual([["independent"]]);
	});

	test("cycles are refused with a stable code", () => {
		const plan = planPluginLoads(
			nodes(
				manifest("a", { dependencies: [{ id: "b", version: "1.0.0" }] }),
				manifest("b", { dependencies: [{ id: "a", version: "1.0.0" }] }),
				manifest("independent"),
			),
		);

		expect(codes(plan)).toEqual({ a: "plugin.dependency_cycle", b: "plugin.dependency_cycle" });
		expect(plan.batches).toEqual([["independent"]]);
	});

	test("a self-dependency is a cycle", () => {
		expect(codes(planPluginLoads(nodes(manifest("a", { dependencies: [{ id: "a", version: "1.0.0" }] }))))).toEqual({
			a: "plugin.dependency_cycle",
		});
	});

	test("a blocked dependency fails its required dependents transitively", () => {
		const plan = planPluginLoads(
			nodes(
				manifest("a", { dependencies: [{ id: "ghost", version: "1.0.0" }] }),
				manifest("b", { dependencies: [{ id: "a", version: "1.0.0" }] }),
				manifest("c", { dependencies: [{ id: "b", version: "1.0.0" }] }),
				manifest("optional", { dependencies: [{ id: "b", version: "1.0.0", optional: true }] }),
			),
		);

		expect(codes(plan)).toEqual({
			a: "plugin.dependency_missing",
			b: "plugin.dependency_failed",
			c: "plugin.dependency_failed",
		});
		expect(plan.batches).toEqual([["optional"]]);
	});

	test("conflicts refuse both sides even when only one declares it", () => {
		const plan = planPluginLoads(nodes(manifest("a", { conflictsWith: ["b"] }), manifest("b"), manifest("independent")));

		expect(codes(plan)).toEqual({ a: "plugin.conflict", b: "plugin.conflict" });
		expect(plan.batches).toEqual([["independent"]]);
	});

	test("a manifest that could not be read loads in the first batch", () => {
		const plan = planPluginLoads([{ name: "broken" }, { name: "healthy", manifest: manifest("healthy") }]);

		expect(plan.batches).toEqual([["broken", "healthy"]]);
		expect(plan.blocked).toEqual([]);
	});
});
