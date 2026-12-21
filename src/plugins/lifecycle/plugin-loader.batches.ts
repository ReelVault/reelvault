import { join } from "node:path";

import type { Logger } from "@reelvault/sdk/common";
import type { PluginManifest } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { mapConcurrent, withTimeout } from "@/utils/async/promise.utils";

import { type BlockedPlugin, dependencyFailedError } from "./plugin-loader.graph";
import { loadPluginManifest } from "./plugin.manifest";
import type { PluginRegistry } from "./plugin.registry";

/** The loader slice needed to run one dependency batch; avoids a circular import. */
export interface PluginBatchHost {
	pluginsDirectory: string;
	registry: PluginRegistry;
	logger: Logger;
	load(name: string, manifest?: PluginManifest): Promise<void>;
}

function firstUnmetDependency(manifest: PluginManifest | undefined, failedIds: ReadonlySet<string>) {
	return manifest?.dependencies?.find((dependency) => !dependency.optional && failedIds.has(dependency.id));
}

/**
 * Manifest reads, pre-flight refusals and per-batch loading for `PluginLoader.loadAll`.
 * Split out so the loader keeps its lifecycle methods focused and file size bounded.
 */
export class PluginLoadBatches {
	private readonly host: PluginBatchHost;

	constructor(host: PluginBatchHost) {
		this.host = host;
	}

	/**
	 * Reads every manifest up front so the dependency graph sees the full loadable set.
	 * Names the directory index already read are reused as-is; the rest are read
	 * concurrently, as everywhere else on this path.
	 */
	async readManifests(
		names: readonly string[],
		preloaded?: ReadonlyMap<string, PluginManifest | undefined>,
	): Promise<Map<string, PluginManifest | undefined>> {
		const missing = names.filter((name) => !(preloaded?.has(name) ?? false));
		const read = await mapConcurrent(missing, serverConfig.plugins.lifecycle.loadConcurrency, async (name) => {
			let manifest: PluginManifest | undefined;
			try {
				manifest = await loadPluginManifest(join(this.host.pluginsDirectory, name));
			} catch {
				// A broken plugin.json is reported by load(), not silently dropped here.
			}

			return manifest;
		});
		const readByName = new Map(missing.map((name, index) => [name, read[index]] as const));

		const manifests = new Map<string, PluginManifest | undefined>();
		for (const name of names) {
			manifests.set(name, preloaded?.has(name) ? preloaded.get(name) : readByName.get(name));
		}

		return manifests;
	}

	/** Records graph refusals before any plugin code runs; returns their ids to seed the batch filter. */
	recordBlocked(blocked: readonly BlockedPlugin[]): Set<string> {
		const failedIds = new Set<string>();
		for (const entry of blocked) {
			this.host.registry.recordFailure(entry.manifest ?? { id: entry.id, name: entry.id, version: "unknown" }, entry.error);
			failedIds.add(entry.id);
			this.host.logger.error("Plugin refused before load", entry.error, { pluginName: entry.name });
		}

		return failedIds;
	}

	/**
	 * The single dependency-failure propagation path: skips every node whose
	 * required dependency already failed — refused by the graph before load, or
	 * failed at load time in an earlier batch — recording its failure once.
	 * `failedIds` carries both sources and grows as batches are refused or fail.
	 */
	filterBatch(
		names: readonly string[],
		manifests: ReadonlyMap<string, PluginManifest | undefined>,
		failedIds: Set<string>,
	): { loadable: string[]; failed: number } {
		const loadable: string[] = [];
		let failed = 0;
		for (const name of names) {
			const manifest = manifests.get(name);
			const unmet = firstUnmetDependency(manifest, failedIds);
			if (manifest && unmet) {
				const error = dependencyFailedError(manifest.id, unmet.id);
				this.host.registry.recordFailure(manifest, error);
				failedIds.add(manifest.id);
				failed++;
				this.host.logger.error("Plugin dependency failed to load", error, { pluginName: name });
				continue;
			}
			loadable.push(name);
		}

		return { loadable, failed };
	}

	/** Loads one batch concurrently and reports which ids must block their dependents. */
	async loadBatch(
		names: readonly string[],
		manifests: ReadonlyMap<string, PluginManifest | undefined>,
	): Promise<{ successful: number; failed: number; failedIds: Set<string> }> {
		const results = await mapConcurrent(
			names,
			serverConfig.plugins.lifecycle.loadConcurrency,
			async (name): Promise<PromiseSettledResult<void>> => {
				try {
					await withTimeout(this.host.load(name, manifests.get(name)), serverConfig.plugins.lifecycle.loadTimeoutMs);

					return { status: "fulfilled", value: undefined };
				} catch (error) {
					return { status: "rejected", reason: error };
				}
			},
		);

		const failedIds = new Set<string>();
		let successful = 0;
		let failed = 0;
		for (let i = 0; i < results.length; i++) {
			const name = names[i];
			const result = results[i];
			if (!(name && result)) continue;

			if (result.status === "fulfilled") {
				successful++;
				continue;
			}
			failed++;
			failedIds.add(manifests.get(name)?.id ?? name);
			this.host.logger.error("Plugin failed to load", result.reason, { pluginName: name });
		}

		return { successful, failed, failedIds };
	}
}
