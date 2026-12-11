import { systemResourcesService } from "@/config/system-resources.service";
import { isMassRemoval } from "@/modules/scanner/utils/scanner.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { checkFileExistence } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";

export interface RemovalAssessment {
	/** Paths confirmed gone from disk — safe to purge from the database. */
	removedFiles: string[];
	/** At least one candidate could not be stat'ed; storage is unreliable. */
	storageUnavailable: boolean;
	/** The scan saw drastically fewer files than the database — likely a dead mount. */
	massRemoval: boolean;
	/** Convenience union: removals must be skipped entirely. */
	skipRemovals: boolean;
}

export interface RemovalAssessmentInput {
	libraryId: string;
	candidates: string[];
	/** Configured library roots; a root that is no longer reachable vetoes every removal. */
	roots?: readonly string[] | undefined;
	existingCount: number;
	filesOnDiskCount: number;
	signal?: AbortSignal | undefined;
}

interface ServiceDependencies {
	existence: (path: string) => Promise<"exists" | "missing" | "unavailable">;
	getIoConcurrency: () => number;
}

const defaultDependencies: ServiceDependencies = {
	existence: (path) => checkFileExistence(path),
	getIoConcurrency: () => systemResourcesService.getIoConcurrency(),
};

/**
 * Decides which removal candidates may actually be purged. A transient
 * stat/glob miss must not delete a file that is still on disk, and a whole
 * unmounted tree must never cascade-delete watched history and markers.
 */
export class RemovalGuard {
	readonly serviceName = "RemovalGuard";
	readonly logger = createLogger("RemovalGuard");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async assess({
		libraryId,
		candidates,
		roots,
		existingCount,
		filesOnDiskCount,
		signal,
	}: RemovalAssessmentInput): Promise<RemovalAssessment> {
		// An unmounted root makes every one of its files stat as ENOENT — exactly
		// like a deletion. A root that is not reachable vetoes removals outright,
		// regardless of how small a share of the library it holds.
		const uniqueRoots = [...new Set(roots ?? [])];
		// Boxed: the concurrent callbacks mutate it, and a local `let` would be
		// narrowed to `false` after the root check.
		const storage = { unavailable: false };
		if (uniqueRoots.length > 0) {
			await mapConcurrent(
				uniqueRoots,
				this.dependencies.getIoConcurrency(),
				async (root) => {
					const state = await this.dependencies.existence(root);
					if (state !== "exists") {
						storage.unavailable = true;
						this.logger.error("Library root is not reachable — refusing to remove records", { libraryId, root, state });
					}
				},
				signal,
			);
		}

		// A root that does not answer vetoes every removal. Statting the
		// candidates now would make a dead mount cost one timeout per file
		// (hours on a large library) only to reach the same refusal.
		if (storage.unavailable) {
			return { removedFiles: [], storageUnavailable: true, massRemoval: false, skipRemovals: true };
		}

		// A range file owns one row per episode, so the same path repeats in the
		// candidate list — stat each path once.
		const uniqueCandidates = [...new Set(candidates)];
		const states = new Map<string, "exists" | "missing" | "unavailable">();
		await mapConcurrent(
			uniqueCandidates,
			this.dependencies.getIoConcurrency(),
			async (candidatePath) => {
				// Once one stat reports unreliable storage the result is already
				// `skipRemovals`; probing the remaining candidates would cost one
				// timeout each for an answer that cannot change anything.
				if (storage.unavailable) return;

				const state = await this.dependencies.existence(candidatePath);
				states.set(candidatePath, state);
				if (state === "exists") {
					this.logger.warn("Keeping media file — re-check found it on disk", { libraryId, path: candidatePath });
				}

				// A stat that failed for any reason other than "not found" (ACL, busy,
				// I/O, timeout) means the storage is unreliable, not that the file was
				// deleted. Never purge records on that basis.
				if (state === "unavailable") storage.unavailable = true;
			},
			signal,
		);
		throwIfAborted(signal);

		const removedFiles: string[] = [];
		const seenPaths = new Set<string>();
		let confirmedRows = 0;
		for (const candidatePath of candidates) {
			if (states.get(candidatePath) !== "missing") continue;

			// The mass-removal ratio is row-weighted (what the DB would purge);
			// the returned list is path-unique.
			confirmedRows++;
			if (!seenPaths.has(candidatePath)) {
				seenPaths.add(candidatePath);
				removedFiles.push(candidatePath);
			}
		}

		const massRemoval = isMassRemoval(existingCount, confirmedRows, filesOnDiskCount);

		return { removedFiles, storageUnavailable: storage.unavailable, massRemoval, skipRemovals: massRemoval || storage.unavailable };
	}
}

export const removalGuard = new RemovalGuard();
