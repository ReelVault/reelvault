import type { PluginManifest } from "@reelvault/sdk/plugin";
import { DomainError } from "@/utils/errors/domain.errors";

/** One directory the loader would call `load()` on, with the manifest read before loading. */
export interface PluginLoadNode {
	/** Directory name under the plugins root (the loader's `load()` argument). */
	name: string;
	/** Undefined when the manifest could not be read; such a node loads first and fails normally. */
	manifest?: PluginManifest | undefined;
}

/** A node refused before any module import, with the reason the admin sees. */
export interface BlockedPlugin {
	name: string;
	id: string;
	manifest?: PluginManifest | undefined;
	error: DomainError;
}

export interface PluginLoadPlan {
	/** Directory names grouped into batches: every batch may run concurrently. */
	batches: string[][];
	/** Plugins that will never be loaded because of a pre-flight graph error. */
	blocked: BlockedPlugin[];
}

export function missingDependencyError(pluginId: string, dependencyId: string): DomainError {
	return new DomainError("validation", `Plugin ${pluginId} requires missing dependency ${dependencyId}`, {
		code: "plugin.dependency_missing",
		params: { plugin: pluginId, dependency: dependencyId },
	});
}

export function dependencyFailedError(pluginId: string, dependencyId: string): DomainError {
	return new DomainError("internal", `Plugin ${pluginId} depends on failed dependency ${dependencyId}`, {
		code: "plugin.dependency_failed",
		params: { plugin: pluginId, dependency: dependencyId },
	});
}

function conflictError(pluginId: string, otherId: string): DomainError {
	return new DomainError("conflict", `Plugin ${pluginId} conflicts with enabled plugin ${otherId}`, {
		code: "plugin.conflict",
		params: { plugin: pluginId, conflict: otherId },
	});
}

function cycleError(pluginId: string): DomainError {
	return new DomainError("validation", `Plugin ${pluginId} is part of a dependency cycle`, {
		code: "plugin.dependency_cycle",
		params: { plugin: pluginId },
	});
}

interface GraphIndex {
	nodeByName: Map<string, PluginLoadNode>;
	/** First directory wins for a duplicated manifest id; the others still load as before. */
	canonicalNameById: Map<string, string>;
}

function indexNodes(nodes: readonly PluginLoadNode[]): GraphIndex {
	const nodeByName = new Map<string, PluginLoadNode>();
	const canonicalNameById = new Map<string, string>();
	for (const node of nodes) {
		nodeByName.set(node.name, node);
		if (node.manifest && !canonicalNameById.has(node.manifest.id)) canonicalNameById.set(node.manifest.id, node.name);
	}

	return { nodeByName, canonicalNameById };
}

function pluginIdOf(node: PluginLoadNode): string {
	return node.manifest?.id ?? node.name;
}

type Blocker = (id: string, error: DomainError) => void;

/** Blocks every directory with the given manifest id (duplicates included). */
function makeBlocker(nodes: readonly PluginLoadNode[], blocked: Map<string, BlockedPlugin>): Blocker {
	return (id, error) => {
		for (const node of nodes) {
			if (pluginIdOf(node) !== id || blocked.has(node.name)) continue;
			blocked.set(node.name, { name: node.name, id, manifest: node.manifest, error });
		}
	};
}

/** Conflicts are symmetric even if only one side declares the other. */
function applyConflicts(nodes: readonly PluginLoadNode[], canonicalNameById: ReadonlyMap<string, string>, block: Blocker): void {
	for (const node of nodes) {
		for (const otherId of node.manifest?.conflictsWith ?? []) {
			if (!canonicalNameById.has(otherId)) continue;
			const id = pluginIdOf(node);
			block(id, conflictError(id, otherId));
			block(otherId, conflictError(otherId, id));
		}
	}
}

/** Required edges; optional dependencies only create an edge when their plugin is loadable. */
function requiredDependencies(node: PluginLoadNode, canonicalNameById: ReadonlyMap<string, string>, block: Blocker): string[] {
	const result: string[] = [];
	for (const dependency of node.manifest?.dependencies ?? []) {
		if (dependency.optional) continue;
		const target = canonicalNameById.get(dependency.id);
		if (!target) {
			block(pluginIdOf(node), missingDependencyError(pluginIdOf(node), dependency.id));
			continue;
		}
		// A self-dependency is a cycle of length one; the DFS below flags it.
		result.push(target);
	}

	return result;
}

function presentOptionalDependencies(node: PluginLoadNode, canonicalNameById: ReadonlyMap<string, string>): string[] {
	const present: string[] = [];
	for (const dependency of node.manifest?.dependencies ?? []) {
		if (!dependency.optional) continue;
		const target = canonicalNameById.get(dependency.id);
		if (target && target !== node.name) present.push(target);
	}

	return present;
}

interface GraphEdges {
	/** Required edges: drive cycles and transitive failure propagation. */
	required: Map<string, string[]>;
	/** Required + present optional edges: drive only load ordering. */
	order: Map<string, string[]>;
}

function collectEdges(nodes: readonly PluginLoadNode[], index: GraphIndex, block: Blocker): GraphEdges {
	const required = new Map<string, string[]>();
	const order = new Map<string, string[]>();
	for (const node of nodes) {
		const dependencies = requiredDependencies(node, index.canonicalNameById, block);
		required.set(node.name, dependencies);
		order.set(node.name, [...dependencies, ...presentOptionalDependencies(node, index.canonicalNameById)]);
	}

	return { required, order };
}

interface CycleContext {
	edges: ReadonlyMap<string, string[]>;
	blocked: Map<string, BlockedPlugin>;
	nodeByName: ReadonlyMap<string, PluginLoadNode>;
	state: Map<string, "visiting" | "done">;
	stack: string[];
	inCycle: Set<string>;
}

/** DFS colouring: only nodes on a back edge are the cycle, not merely nodes behind one. */
function visitCycle(name: string, context: CycleContext): void {
	if (context.state.has(name)) return;
	context.state.set(name, "visiting");
	context.stack.push(name);

	for (const dependency of context.edges.get(name) ?? []) {
		if (context.blocked.has(dependency)) continue;
		if (context.state.get(dependency) === "visiting") {
			const index = context.stack.indexOf(dependency);
			for (const member of context.stack.slice(index === -1 ? 0 : index)) context.inCycle.add(member);
		} else if (!context.state.has(dependency)) {
			visitCycle(dependency, context);
		}
	}

	context.stack.pop();
	context.state.set(name, "done");
}

function detectCycles(
	nodes: readonly PluginLoadNode[],
	edges: ReadonlyMap<string, string[]>,
	blocked: Map<string, BlockedPlugin>,
	index: GraphIndex,
): void {
	const context: CycleContext = {
		edges,
		blocked,
		nodeByName: index.nodeByName,
		state: new Map(),
		stack: [],
		inCycle: new Set(),
	};
	for (const node of nodes) {
		if (!blocked.has(node.name)) visitCycle(node.name, context);
	}
	for (const name of context.inCycle) {
		const node = index.nodeByName.get(name);
		const id = node ? pluginIdOf(node) : name;
		blocked.set(name, { name, id, manifest: node?.manifest, error: cycleError(id) });
	}
}

/** A blocked dependency (conflict, missing, cycle) fails its required dependents transitively. */
function propagateFailures(
	nodes: readonly PluginLoadNode[],
	edges: ReadonlyMap<string, string[]>,
	blocked: Map<string, BlockedPlugin>,
	block: Blocker,
	index: GraphIndex,
): void {
	let changed = true;
	while (changed) {
		changed = false;
		for (const node of nodes) {
			if (blocked.has(node.name)) continue;
			const dependencyName = (edges.get(node.name) ?? []).find((name) => blocked.has(name));
			if (!dependencyName) continue;
			const dependencyNode = index.nodeByName.get(dependencyName);
			block(pluginIdOf(node), dependencyFailedError(pluginIdOf(node), dependencyNode ? pluginIdOf(dependencyNode) : dependencyName));
			changed = true;
		}
	}
}

/** Kahn batches: indegree counts only required dependencies that are still loadable. */
function buildBatches(
	nodes: readonly PluginLoadNode[],
	edges: ReadonlyMap<string, string[]>,
	blocked: ReadonlyMap<string, BlockedPlugin>,
): string[][] {
	const pending = new Map<string, Set<string>>();
	const dependents = new Map<string, string[]>();
	for (const node of nodes) {
		if (blocked.has(node.name)) continue;
		const dependencies = (edges.get(node.name) ?? []).filter((name) => !blocked.has(name));
		pending.set(node.name, new Set(dependencies));
		for (const dependency of dependencies) dependents.set(dependency, [...(dependents.get(dependency) ?? []), node.name]);
	}

	const batches: string[][] = [];
	while (pending.size > 0) {
		const ready = [...pending.entries()]
			.filter(([, dependencies]) => dependencies.size === 0)
			.map(([name]) => name)
			.toSorted();
		if (ready.length === 0) break;

		batches.push(ready);
		for (const name of ready) {
			pending.delete(name);
			for (const dependent of dependents.get(name) ?? []) pending.get(dependent)?.delete(name);
		}
	}

	return batches;
}

/**
 * Builds the boot load plan from manifests read before any plugin module is imported.
 *
 * Required dependencies define edges; optional dependencies only order a plugin
 * after another when that plugin is actually present and loadable. Conflicts,
 * missing required dependencies and cycles are refused up front. Independent
 * nodes stay in the same batch so boot keeps its bounded concurrency.
 */
export function planPluginLoads(nodes: readonly PluginLoadNode[]): PluginLoadPlan {
	const index = indexNodes(nodes);
	const blocked = new Map<string, BlockedPlugin>();
	const block = makeBlocker(nodes, blocked);
	applyConflicts(nodes, index.canonicalNameById, block);
	const edges = collectEdges(nodes, index, block);
	detectCycles(nodes, edges.required, blocked, index);
	propagateFailures(nodes, edges.required, blocked, block, index);

	return { batches: buildBatches(nodes, edges.order, blocked), blocked: [...blocked.values()] };
}
