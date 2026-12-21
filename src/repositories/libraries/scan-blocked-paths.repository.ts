import { resolve, sep } from "node:path";

import { and, eq, inArray } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { isCanonicalAbsolutePath, normalizePath } from "@/utils/filesystem/path.utils";

/**
 * Blocked parents prepared once for a whole list: normalized strings for the
 * exact match, canonical absolute parents for the separator-prefix check, and
 * resolved prefixes for every other parent. Splitting by canonicality mirrors
 * `isSubpath`: canonical pairs compare on the normalized strings, all other
 * pairs compare on the resolved forms (so `..`/`.` segments and relative
 * entries resolve exactly as they did when every pair was resolved per file).
 */
interface PreparedBlockedPaths {
	exactParents: ReadonlySet<string>;
	canonicalParents: readonly string[];
	resolvedPrefixes: readonly string[];
}

function prepareBlockedPaths(blockedPaths: readonly string[]): PreparedBlockedPaths {
	const exactParents = new Set<string>();
	const canonicalParents: string[] = [];
	const resolvedPrefixes: string[] = [];
	for (const blocked of blockedPaths) {
		const parent = normalizePath(blocked);
		if (exactParents.has(parent)) continue;
		exactParents.add(parent);
		if (sep === "/" && (parent === "/" || isCanonicalAbsolutePath(parent))) {
			canonicalParents.push(parent);
		} else {
			const resolvedParent = resolve(parent);
			resolvedPrefixes.push(resolvedParent.endsWith(sep) ? resolvedParent : `${resolvedParent}${sep}`);
		}
	}

	return { exactParents, canonicalParents, resolvedPrefixes };
}

function matchesCanonicalParents(candidate: string, canonicalParents: readonly string[]): boolean {
	for (const parent of canonicalParents) {
		if (parent === "/") return true;
		if (candidate.length > parent.length && candidate.startsWith(parent) && candidate.charCodeAt(parent.length) === 47 /* / */) {
			return true;
		}
	}

	return false;
}

function matchesResolvedPrefixes(resolvedCandidate: string, prefixes: readonly string[]): boolean {
	for (const prefix of prefixes) {
		if (resolvedCandidate.startsWith(prefix)) return true;
	}

	return false;
}

function isPreparedBlocked(candidate: string, prepared: PreparedBlockedPaths): boolean {
	if (prepared.exactParents.has(candidate)) return true;
	const { canonicalParents, resolvedPrefixes } = prepared;
	let candidateIsCanonical = false;
	if (canonicalParents.length > 0) {
		candidateIsCanonical = candidate === "/" || isCanonicalAbsolutePath(candidate);
		if (candidateIsCanonical && matchesCanonicalParents(candidate, canonicalParents)) return true;
	}
	const needsResolvedCanonical = !candidateIsCanonical && canonicalParents.length > 0;
	if (resolvedPrefixes.length === 0 && !needsResolvedCanonical) return false;
	const resolvedCandidate = resolve(candidate);
	if (matchesResolvedPrefixes(resolvedCandidate, resolvedPrefixes)) return true;
	if (!needsResolvedCanonical) return false;
	for (const parent of canonicalParents) {
		const prefix = parent === "/" ? "/" : `${parent}${sep}`;
		if (resolvedCandidate.startsWith(prefix)) return true;
	}

	return false;
}

/** A blocked path blocks itself and everything below it. */
export function isBlockedPath(filePath: string, blockedPaths: readonly string[]): boolean {
	return isPreparedBlocked(normalizePath(filePath), prepareBlockedPaths(blockedPaths));
}

/** Paths a scan may still ingest — blocked paths and their descendants are dropped. */
export function filterUnblockedPaths(paths: readonly string[], blockedPaths: readonly string[]): string[] {
	if (blockedPaths.length === 0) return [...paths];
	const prepared = prepareBlockedPaths(blockedPaths);

	return paths.filter((path) => !isPreparedBlocked(normalizePath(path), prepared));
}

export class ScanBlockedPathsRepository {
	readonly table = schema.scanBlockedPaths;

	async list(libraryId: string): Promise<string[]> {
		const rows = await databaseFactory
			.getClient()
			.select({ path: this.table.path })
			.from(this.table)
			.where(eq(this.table.libraryId, libraryId))
			.orderBy(this.table.path);

		return rows.map((row) => row.path);
	}

	/** Inserts only paths that were not blocked already; returns the number added. */
	async addMany(libraryId: string, paths: readonly string[]): Promise<number> {
		let inserted = 0;
		await forEachChunked(paths, async (chunk) => {
			const rows = await databaseFactory
				.getClient()
				.insert(this.table)
				.values(chunk.map((path) => ({ libraryId, path })))
				.onConflictDoNothing()
				.returning({ path: this.table.path });
			inserted += rows.length;
		});

		return inserted;
	}

	/** Removes exact blocked paths; returns the number removed. */
	async removeMany(libraryId: string, paths: readonly string[]): Promise<number> {
		let removed = 0;
		await forEachChunked(paths, async (chunk) => {
			const rows = await databaseFactory
				.getClient()
				.delete(this.table)
				.where(and(eq(this.table.libraryId, libraryId), inArray(this.table.path, chunk)))
				.returning({ path: this.table.path });
			removed += rows.length;
		});

		return removed;
	}

	/** Paths a scan may still ingest — blocked paths and their descendants are dropped. */
	async filterUnblocked(libraryId: string, paths: readonly string[]): Promise<string[]> {
		return filterUnblockedPaths(paths, await this.list(libraryId));
	}
}

export const scanBlockedPathsRepository = new ScanBlockedPathsRepository();
