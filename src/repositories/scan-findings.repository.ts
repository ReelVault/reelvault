import type { ScanFindingStatus } from "@reelvault/sdk/common";
import { and, eq, inArray, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import type { ScanFindingReason } from "@/integrations/drizzle-orm/constants/scan-findings.constants";
import { type DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { isBlockedPath, scanBlockedPathsRepository } from "@/repositories/scan-blocked-paths.repository";
import { isSubpath } from "@/utils/path.utils";

const scanFindingsAccess = defineTableAccess("scanFindings", { primaryKeyColumn: "libraryId" });

export interface ScanFindingInput {
	libraryId: string;
	filePath: string;
	fileName: string;
	reason: ScanFindingReason;
}

export interface ScanFindingItem {
	filePath: string;
	fileName: string;
	reason: ScanFindingReason;
}

export interface CurationFindingsQuery {
	libraryId?: string | undefined;
	status?: "active" | "ignored" | "all" | undefined;
	reason?: ScanFindingReason | undefined;
	q?: string | undefined;
	blocked?: boolean | undefined;
	page: number;
	limit: number;
}

export interface CurationFindingItem extends ScanFindingItem {
	libraryId: string;
	status: "active" | "ignored";
	blocked: boolean;
}

export class ScanFindingsRepository {
	readonly table = schema.scanFindings;
	private readonly database: Pick<DatabaseFactory, "getClient" | "runWrite">;

	constructor(database: Pick<DatabaseFactory, "getClient" | "runWrite"> = databaseFactory) {
		this.database = database;
	}

	/**
	 * Standalone writes queue on the transaction lock so a concurrent open
	 * transaction can't make them busy-wait on the event loop; writes already
	 * inside a caller's transaction run directly.
	 */
	private async write<T>(run: (tx?: DatabaseTransaction) => Promise<T>, tx?: DatabaseTransaction): Promise<T> {
		if (tx) return await run(tx);

		return await this.database.runWrite(async () => await run());
	}

	async upsert(input: ScanFindingInput, tx?: DatabaseTransaction): Promise<void> {
		await this.write(async (activeTx) => {
			await scanFindingsAccess.upsert({
				values: {
					libraryId: input.libraryId,
					filePath: input.filePath,
					fileName: input.fileName,
					reason: input.reason,
				},
				target: [scanFindingsAccess.table.libraryId, scanFindingsAccess.table.filePath],
				set: { fileName: input.fileName, reason: input.reason, updatedAt: new Date() },
				tx: activeTx,
			});
		}, tx);
	}

	async remove(libraryId: string, filePath: string, tx?: DatabaseTransaction): Promise<void> {
		await this.write(async (activeTx) => {
			await this.database
				.getClient({ tx: activeTx })
				.delete(this.table)
				.where(and(eq(this.table.libraryId, libraryId), eq(this.table.filePath, filePath)));
		}, tx);
	}

	/** Bulk delete chunked to SQLite's bound-variable limit (one statement per chunk). */
	async removeMany(libraryId: string, filePaths: readonly string[], tx?: DatabaseTransaction): Promise<void> {
		await this.write(async (activeTx) => {
			await forEachChunked(filePaths, async (chunk) => {
				await this.database
					.getClient({ tx: activeTx })
					.delete(this.table)
					.where(and(eq(this.table.libraryId, libraryId), inArray(this.table.filePath, chunk)));
			});
		}, tx);
	}

	/** Findings of one status; with no status, every finding (pruning needs both). */
	async list(libraryId: string, status?: ScanFindingStatus, tx?: DatabaseTransaction): Promise<ScanFindingItem[]> {
		const conditions = [eq(this.table.libraryId, libraryId)];
		if (status) conditions.push(status === "ignored" ? isNotNull(this.table.ignoredAt) : isNull(this.table.ignoredAt));

		return await this.database
			.getClient({ tx })
			.select({ filePath: this.table.filePath, fileName: this.table.fileName, reason: this.table.reason })
			.from(this.table)
			.where(and(...conditions))
			.orderBy(this.table.filePath);
	}

	/**
	 * Findings of one status plus the active/ignored counts for the status tabs
	 * in ONE statement: the data rows UNION a single counts row (an empty path
	 * marks it). The counts row also carries whether the library row exists, so
	 * the caller's not-found check costs no extra round trip (with warm caches
	 * the check bought nothing at all).
	 */
	listWithCounts(
		libraryId: string,
		status?: ScanFindingStatus,
	): { items: ScanFindingItem[]; counts: { active: number; ignored: number }; libraryExists: boolean } {
		let statusCondition = sql``;
		if (status === "ignored") statusCondition = sql`AND ignored_at IS NOT NULL`;
		else if (status === "active") statusCondition = sql`AND ignored_at IS NULL`;
		const rows = this.database.getClient().all<{
			filePath: string;
			fileName: string;
			reason: ScanFindingReason;
			activeCount: number | null;
			ignoredCount: number | null;
			libraryExists: number | null;
		}>(sql`
			SELECT file_path AS filePath, file_name AS fileName, reason AS reason, NULL AS activeCount, NULL AS ignoredCount, NULL AS libraryExists
			FROM scan_findings
			WHERE library_id = ${libraryId} ${statusCondition}
			UNION ALL
			SELECT '', '', '', coalesce(sum(CASE WHEN ignored_at IS NULL THEN 1 ELSE 0 END), 0), coalesce(sum(CASE WHEN ignored_at IS NOT NULL THEN 1 ELSE 0 END), 0), (SELECT count(*) FROM libraries WHERE id = ${libraryId})
			FROM scan_findings
			WHERE library_id = ${libraryId}
			ORDER BY filePath
		`);

		const items: ScanFindingItem[] = [];
		let active = 0;
		let ignored = 0;
		let libraryExists = false;
		for (const row of rows) {
			if (row.filePath.length === 0) {
				active = row.activeCount ?? 0;
				ignored = row.ignoredCount ?? 0;
				libraryExists = row.libraryExists === 1;
				continue;
			}

			items.push({ filePath: row.filePath, fileName: row.fileName, reason: row.reason });
		}

		return { items, counts: { active, ignored }, libraryExists };
	}

	/**
	 * Curator list: server-side paging, status/reason/library filters and a
	 * substring search over the path and name. `blocked` is a correlated probe
	 * on the blocked-path table, so filtering never loads the whole block list.
	 */
	async findCurationPage(query: CurationFindingsQuery): Promise<{ data: CurationFindingItem[]; total: number }> {
		const conditions: SQL[] = [];
		if (query.libraryId) conditions.push(eq(this.table.libraryId, query.libraryId));
		if (query.status === "active") conditions.push(isNull(this.table.ignoredAt));
		else if (query.status === "ignored") conditions.push(isNotNull(this.table.ignoredAt));
		if (query.reason) conditions.push(eq(this.table.reason, query.reason));
		if (query.q) {
			conditions.push(
				sql`(instr(lower(${this.table.fileName}), lower(${query.q})) > 0 OR instr(lower(${this.table.filePath}), lower(${query.q})) > 0)`,
			);
		}

		const blocked = sql`exists (select 1 from ${schema.scanBlockedPaths} where ${schema.scanBlockedPaths.libraryId} = ${this.table.libraryId} and (${schema.scanBlockedPaths.path} = ${this.table.filePath} or instr(${this.table.filePath}, ${schema.scanBlockedPaths.path} || '/') = 1))`;
		if (query.blocked === true) conditions.push(blocked);
		if (query.blocked === false) conditions.push(sql`not ${blocked}`);

		const where = conditions.length > 0 ? and(...conditions) : undefined;
		const client = this.database.getClient();
		const [rows, total] = await Promise.all([
			client
				.select({
					libraryId: this.table.libraryId,
					filePath: this.table.filePath,
					fileName: this.table.fileName,
					reason: this.table.reason,
					ignored: this.table.ignoredAt,
				})
				.from(this.table)
				.where(where)
				.orderBy(this.table.libraryId, this.table.filePath)
				.limit(query.limit)
				.offset((query.page - 1) * query.limit),
			client.$count(this.table, where),
		]);

		const blockedByLibrary = new Map<string, string[]>();
		await Promise.all(
			[...new Set(rows.map((row) => row.libraryId))].map(async (libraryId) => {
				blockedByLibrary.set(libraryId, await scanBlockedPathsRepository.list(libraryId));
			}),
		);

		return {
			data: rows.map((row) => ({
				libraryId: row.libraryId,
				filePath: row.filePath,
				fileName: row.fileName,
				reason: row.reason,
				status: row.ignored === null ? "active" : "ignored",
				blocked: isBlockedPath(row.filePath, blockedByLibrary.get(row.libraryId) ?? []),
			})),
			total,
		};
	}

	async findByPath(libraryId: string, filePath: string): Promise<ScanFindingItem | null> {
		const [finding] = await this.database
			.getClient()
			.select({ filePath: this.table.filePath, fileName: this.table.fileName, reason: this.table.reason })
			.from(this.table)
			.where(and(eq(this.table.libraryId, libraryId), eq(this.table.filePath, filePath)))
			.limit(1);

		return finding ?? null;
	}

	/** Ignores a finding, or restores it when `ignored` is false. Resolves false when no finding has that path. */
	async setIgnored(libraryId: string, filePath: string, ignored: boolean, tx?: DatabaseTransaction): Promise<boolean> {
		const updated = await this.write(
			async (activeTx) =>
				await this.database
					.getClient({ tx: activeTx })
					.update(this.table)
					.set({ ignoredAt: ignored ? new Date() : null })
					.where(and(eq(this.table.libraryId, libraryId), eq(this.table.filePath, filePath)))
					.returning({ filePath: this.table.filePath }),
			tx,
		);

		return updated.length > 0;
	}

	/**
	 * Drops findings for files that are gone from disk or no longer enumerated
	 * (e.g. a file became hidden, or the scan covered only some roots) — only
	 * findings inside the scanned roots are considered.
	 */
	async pruneStale(libraryId: string, scannedFilePaths: readonly string[], scannedRoots: readonly string[]): Promise<void> {
		if (scannedRoots.length === 0) return;

		const findings = await this.list(libraryId);
		if (findings.length === 0) return;

		const seen = new Set(scannedFilePaths);
		const stalePaths: string[] = [];
		for (const finding of findings) {
			const withinScannedRoot = scannedRoots.some((root) => isSubpath(finding.filePath, root));
			if (withinScannedRoot && !seen.has(finding.filePath)) {
				stalePaths.push(finding.filePath);
			}
		}

		await this.removeMany(libraryId, stalePaths);
	}
}

export const scanFindingsRepository = new ScanFindingsRepository();
