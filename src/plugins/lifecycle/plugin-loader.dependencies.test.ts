import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PluginManifest } from "@reelvault/sdk/plugin";
import { write } from "bun";

import { DomainError } from "@/utils/errors/domain.errors";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import type { PluginConfig } from "./plugin.config";
import { PluginLoader } from "./plugin.loader";
import { PluginRegistry } from "./plugin.registry";

const orderKey = "__reelvaultDependencyOrder";
const temporaryDirectories: string[] = [];
const stubs: Array<{ restore(): void }> = [];
useTestDatabase();

function manifest(id: string, extra: Partial<PluginManifest> = {}): PluginManifest {
	return {
		id,
		name: id,
		version: "1.0.0",
		entry: "./index.mjs",
		capabilities: ["eventHandler"],
		...extra,
	};
}

function source(id: string, fail = false): string {
	return `const order = globalThis.${orderKey} ??= [];
export default {
  async setup() {
    order.push("${id}");
    ${fail ? 'throw new Error("provider setup failed");' : ""}
  },
};
`;
}

async function writePlugin(pluginsDirectory: string, entry: PluginManifest, sourceText = source(entry.id)): Promise<void> {
	const directory = join(pluginsDirectory, entry.id);
	await mkdir(directory, { recursive: true });
	await write(join(directory, "plugin.json"), JSON.stringify(entry));
	await write(join(directory, "index.mjs"), sourceText);
}

function configStub(): PluginConfig {
	const config: Pick<PluginConfig, "load"> = { load: async () => ({}) };

	return config as PluginConfig;
}

async function fixture(): Promise<{ loader: PluginLoader; registry: PluginRegistry; pluginsDirectory: string }> {
	const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-dependencies-"));
	temporaryDirectories.push(pluginsDirectory);
	const registry = new PluginRegistry();

	return {
		loader: new PluginLoader(configStub(), registry, pluginsDirectory),
		registry,
		pluginsDirectory,
	};
}

function order(): string[] {
	return ((globalThis as Record<string, unknown>)[orderKey] ?? []) as string[];
}

afterEach(async () => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	Reflect.deleteProperty(globalThis, orderKey);
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

interface RecordedFailure {
	id: string;
	code: string;
	dependency: string | number | boolean | null | undefined;
}

/** Delegates to the real registry while recording failures, so a failure recorded twice is directly observable. */
function countingRecordFailures(registry: PluginRegistry): RecordedFailure[] {
	const recorded: RecordedFailure[] = [];
	const realRecordFailure = registry.recordFailure.bind(registry);
	const stub = stubMethod(registry, "recordFailure", (...args: Parameters<typeof realRecordFailure>) => {
		const error = args[1];
		recorded.push({
			id: args[0].id,
			code: error instanceof DomainError ? error.code : "not-a-domain-error",
			dependency: error instanceof DomainError ? error.params?.dependency : undefined,
		});

		return realRecordFailure(...args);
	});
	stubs.push(stub);

	return recorded;
}

describe("plugin loader dependency graph", () => {
	test("loads a chain and a diamond in dependency order", async () => {
		const pluginsDirectory = await mkdtemp(join(tmpdir(), "reelvault-dependencies-"));
		temporaryDirectories.push(pluginsDirectory);
		const registry = new PluginRegistry();
		await writePlugin(pluginsDirectory, manifest("org.example.a", { dependencies: [{ id: "org.example.root", version: "1.0.0" }] }));
		await writePlugin(pluginsDirectory, manifest("org.example.root"));
		await writePlugin(
			pluginsDirectory,
			manifest("org.example.b", {
				dependencies: [
					{ id: "org.example.a", version: "1.0.0" },
					{ id: "org.example.c", version: "1.0.0" },
				],
			}),
		);
		await writePlugin(pluginsDirectory, manifest("org.example.c", { dependencies: [{ id: "org.example.a", version: "1.0.0" }] }));

		const loader = new PluginLoader(configStub(), registry, pluginsDirectory);
		await loader.loadAll();

		for (const id of ["org.example.root", "org.example.a", "org.example.b", "org.example.c"]) {
			expect(registry.get(id)?.state).toBe("enabled");
		}
		const started = order();
		expect(started.indexOf("org.example.root")).toBeLessThan(started.indexOf("org.example.a"));
		expect(started.indexOf("org.example.a")).toBeLessThan(started.indexOf("org.example.b"));
		expect(started.indexOf("org.example.a")).toBeLessThan(started.indexOf("org.example.c"));
	});

	test("missing required dependency is refused while an optional one is ignored", async () => {
		const { loader, registry, pluginsDirectory } = await fixture();
		await writePlugin(
			pluginsDirectory,
			manifest("org.example.optional", { dependencies: [{ id: "org.example.absent", version: "1.0.0", optional: true }] }),
		);
		await writePlugin(pluginsDirectory, manifest("org.example.needs", { dependencies: [{ id: "org.example.absent", version: "1.0.0" }] }));

		await loader.loadAll();

		expect(registry.get("org.example.optional")?.state).toBe("enabled");
		expect(registry.getFailedStatuses()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "org.example.needs", state: "failed", errorCode: "plugin.dependency_missing" }),
			]),
		);
	});

	test("a failed dependency fails its dependents unless the dependency is optional", async () => {
		const { loader, registry, pluginsDirectory } = await fixture();
		await writePlugin(pluginsDirectory, manifest("org.example.provider"), source("org.example.provider", true));
		await writePlugin(
			pluginsDirectory,
			manifest("org.example.consumer", { dependencies: [{ id: "org.example.provider", version: "1.0.0" }] }),
		);
		await writePlugin(
			pluginsDirectory,
			manifest("org.example.optional-consumer", { dependencies: [{ id: "org.example.provider", version: "1.0.0", optional: true }] }),
		);
		await writePlugin(
			pluginsDirectory,
			manifest("org.example.downstream", { dependencies: [{ id: "org.example.consumer", version: "1.0.0" }] }),
		);

		await loader.loadAll();

		expect(registry.get("org.example.optional-consumer")?.state).toBe("enabled");
		expect(registry.getFailedStatuses()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "org.example.consumer", state: "failed", errorCode: "plugin.dependency_failed" }),
				expect.objectContaining({ id: "org.example.downstream", state: "failed", errorCode: "plugin.dependency_failed" }),
				expect.objectContaining({ id: "org.example.provider", state: "failed", errorCode: "plugin.load_failed" }),
			]),
		);
		expect(order()).toEqual(["org.example.provider", "org.example.optional-consumer"]);
	});
});

describe("plugin loader dependency failure propagation", () => {
	test("a missing dependency records each transitive dependent failure once with plugin.dependency_failed naming its immediate dependency", async () => {
		const { loader, registry, pluginsDirectory } = await fixture();
		const recorded = countingRecordFailures(registry);
		await writePlugin(pluginsDirectory, manifest("org.example.a", { dependencies: [{ id: "org.example.ghost", version: "1.0.0" }] }));
		await writePlugin(pluginsDirectory, manifest("org.example.b", { dependencies: [{ id: "org.example.a", version: "1.0.0" }] }));
		await writePlugin(pluginsDirectory, manifest("org.example.c", { dependencies: [{ id: "org.example.b", version: "1.0.0" }] }));
		await writePlugin(
			pluginsDirectory,
			manifest("org.example.optional", { dependencies: [{ id: "org.example.b", version: "1.0.0", optional: true }] }),
		);

		await loader.loadAll();

		expect(recorded).toEqual([
			{ id: "org.example.a", code: "plugin.dependency_missing", dependency: "org.example.ghost" },
			{ id: "org.example.b", code: "plugin.dependency_failed", dependency: "org.example.a" },
			{ id: "org.example.c", code: "plugin.dependency_failed", dependency: "org.example.b" },
		]);
		expect(registry.get("org.example.optional")?.state).toBe("enabled");
		expect(order()).toEqual(["org.example.optional"]);
	});

	test("a dependency cycle refuses its downstream required dependents with plugin.dependency_failed", async () => {
		const { loader, registry, pluginsDirectory } = await fixture();
		await writePlugin(pluginsDirectory, manifest("org.example.x", { dependencies: [{ id: "org.example.y", version: "1.0.0" }] }));
		await writePlugin(pluginsDirectory, manifest("org.example.y", { dependencies: [{ id: "org.example.x", version: "1.0.0" }] }));
		await writePlugin(pluginsDirectory, manifest("org.example.c", { dependencies: [{ id: "org.example.x", version: "1.0.0" }] }));
		await writePlugin(pluginsDirectory, manifest("org.example.d", { dependencies: [{ id: "org.example.c", version: "1.0.0" }] }));

		await loader.loadAll();

		expect(registry.getFailedStatuses()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "org.example.x", errorCode: "plugin.dependency_cycle" }),
				expect.objectContaining({ id: "org.example.y", errorCode: "plugin.dependency_cycle" }),
				expect.objectContaining({ id: "org.example.c", errorCode: "plugin.dependency_failed" }),
				expect.objectContaining({ id: "org.example.d", errorCode: "plugin.dependency_failed" }),
			]),
		);
		expect(order()).toEqual([]);
	});
});

describe("plugin loader dependency graph refusals", () => {
	test("a dependency cycle is refused with plugin.dependency_cycle", async () => {
		const { loader, registry, pluginsDirectory } = await fixture();
		await writePlugin(pluginsDirectory, manifest("org.example.x", { dependencies: [{ id: "org.example.y", version: "1.0.0" }] }));
		await writePlugin(pluginsDirectory, manifest("org.example.y", { dependencies: [{ id: "org.example.x", version: "1.0.0" }] }));

		await loader.loadAll();

		expect(registry.getFailedStatuses()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "org.example.x", errorCode: "plugin.dependency_cycle" }),
				expect.objectContaining({ id: "org.example.y", errorCode: "plugin.dependency_cycle" }),
			]),
		);
		expect(order()).toEqual([]);
	});

	test("conflicting enabled plugins are both refused with plugin.conflict", async () => {
		const { loader, registry, pluginsDirectory } = await fixture();
		await writePlugin(pluginsDirectory, manifest("org.example.first", { conflictsWith: ["org.example.second"] }));
		await writePlugin(pluginsDirectory, manifest("org.example.second"));

		await loader.loadAll();

		expect(registry.getFailedStatuses()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "org.example.first", errorCode: "plugin.conflict" }),
				expect.objectContaining({ id: "org.example.second", errorCode: "plugin.conflict" }),
			]),
		);
	});
});
