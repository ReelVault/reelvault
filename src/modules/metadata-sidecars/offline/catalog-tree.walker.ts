import { basename, dirname, join, relative } from "node:path";
import { systemResourcesService } from "@/config/system-resources.service";
import { isIgnoredFixedPath } from "@/modules/scanner/disk/file.scanner";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { errorMessage } from "@/utils/errors/domain.errors";
import { type DirectoryEntry, readDirectoryEntries } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";

export interface CatalogDirectoryNode {
	readonly files: string[];
	readonly subdirectories: string[];
}

interface ServiceDependencies {
	listEntries: (directory: string) => Promise<readonly DirectoryEntry[]>;
	getIoConcurrency: () => number;
}

const defaultDependencies: ServiceDependencies = {
	listEntries: readDirectoryEntries,
	getIoConcurrency: () => systemResourcesService.getIoConcurrency(),
};

/**
 * Walks a library root once and groups every file/directory by its parent path,
 * so per-document lookups (video files next to a movie/series document) don't
 * re-traverse the tree.
 */
export class CatalogTreeWalker {
	readonly serviceName = "CatalogTreeWalker";
	readonly logger = createLogger("CatalogTreeWalker");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async collect(root: string): Promise<Map<string, CatalogDirectoryNode>> {
		const tree = new Map<string, CatalogDirectoryNode>();
		const visit = async (directory: string): Promise<void> => {
			const entries = await this.dependencies.listEntries(directory).catch((error: unknown) => {
				// An unreadable directory must not masquerade as an empty one during a
				// full catalog rebuild — the missing files would be undiagnosable.
				this.logger.warn("Directory unreadable during catalog rebuild — treated as empty", {
					directory,
					error: errorMessage(error),
				});

				return [];
			});
			const files: string[] = [];
			const subdirectories: string[] = [];
			for (const entry of entries) {
				const joined = join(directory, entry.name);
				if (entry.isFile) files.push(joined);
				else if (entry.isDirectory) subdirectories.push(joined);
			}

			tree.set(directory, { files, subdirectories });
			// Bounded walk: an unbounded Promise.all over a deep tree queues one
			// readdir per directory at once (slow NAS/SD starvation).
			await mapConcurrent(subdirectories, this.dependencies.getIoConcurrency(), async (subdirectory) => {
				await visit(subdirectory);
			});
		};
		await visit(root);

		return tree;
	}
}

export function findMatchingFiles(
	tree: ReadonlyMap<string, CatalogDirectoryNode>,
	directory: string,
	match: (path: string) => boolean,
	options: { recursive?: boolean } = {},
): string[] {
	const matched: string[] = [];
	const visit = (current: string): void => {
		const node = tree.get(current);
		if (!node) return;

		for (const filePath of node.files) {
			if (match(filePath)) matched.push(filePath);
		}

		if (options.recursive === false) return;

		for (const subdirectory of node.subdirectories) visit(subdirectory);
	};
	visit(directory);

	return matched;
}

/**
 * Finds one sidecar document per directory (case-insensitive), picked by the
 * declared name priority. The online locator prefers the standard Kodi name
 * over the ReelVault snapshot; importing both would create duplicate titles.
 * Files the scanner's fixed rules ignore never become documents.
 */
export function findDocumentsByNames(tree: ReadonlyMap<string, CatalogDirectoryNode>, root: string, names: readonly string[]): string[] {
	const priorities = new Map(names.map((name, index) => [name.toLowerCase(), index]));
	const selected = new Map<string, { path: string; priority: number }>();
	for (const path of findMatchingFiles(tree, root, (candidate) => priorities.has(basename(candidate).toLowerCase()))) {
		if (isIgnoredFixedPath(relative(root, path))) continue;

		const directory = dirname(path);
		const priority = priorities.get(basename(path).toLowerCase());
		if (priority === undefined) continue;

		const current = selected.get(directory);
		if (current === undefined || priority < current.priority) selected.set(directory, { path, priority });
	}

	return [...selected.values()].map((entry) => entry.path);
}
