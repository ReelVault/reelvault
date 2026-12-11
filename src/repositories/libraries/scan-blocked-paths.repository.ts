import { and, eq, inArray } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { isSubpath, normalizePath } from "@/utils/filesystem/path.utils";

/** A blocked path blocks itself and everything below it. */
export function isBlockedPath(filePath: string, blockedPaths: readonly string[]): boolean {
	const candidate = normalizePath(filePath);

	return blockedPaths.some((blocked) => {
		const parent = normalizePath(blocked);

		return candidate === parent || isSubpath(candidate, parent);
	});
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
		const blocked = await this.list(libraryId);
		if (blocked.length === 0) return [...paths];

		return paths.filter((path) => !isBlockedPath(path, blocked));
	}
}

export const scanBlockedPathsRepository = new ScanBlockedPathsRepository();
