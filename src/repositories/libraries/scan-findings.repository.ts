import { and, eq, inArray, isNotNull, isNull, lt, type SQL, sql } from "drizzle-orm";

import type { ScanFindingReason, ScanFindingSource } from "@/integrations/drizzle-orm/constants/scan-findings.constants";
import { type DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { excludedColumn } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { isSubpath } from "@/utils/filesystem/path.utils";

import { isBlockedPath, scanBlockedPathsRepository } from "./scan-blocked-paths.repository";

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

/** An `audit` or `decode` finding; `detail` is the source's JSON payload, stored as written. */
export interface DerivedFindingInput {
	libraryId: string;
	filePath: string;
	fileName: string;
	reason: ScanFindingReason;
	mediaFileId: string | null;
	detail: string;
}

export interface CurationFindingsQuery {
	libraryId?: string | undefined;
	status?: "active" | "ignored" | "all" | undefined;
	source?: ScanFindingSource | undefined;
	reason?: ScanFindingReason | undefined;
	q?: string | undefined;
	blocked?: boolean | undefined;
	page: number;
	limit: number;
}

export interface CurationFindingRow extends ScanFindingItem {
	libraryId: string;
	source: ScanFindingSource;
	status: "active" | "ignored";
	blocked: boolean;
	mediaFileId: string | null;
	detail: string | null;
}

const SCAN_SOURCE: ScanFindingSource = "scan";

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
					source: SCAN_SOURCE,
					reason: input.reason,
				},
				target: [scanFindingsAccess.table.libraryId, scanFindingsAccess.table.filePath, scanFindingsAccess.table.source],
				set: { fileName: input.fileName, reason: input.reason, updatedAt: new Date() },
				tx: activeTx,
			});
		}, tx);
	}

	/** Drops the scan finding of a path once the file was ingested; audit and decode findings stay. */
	async remove(libraryId: string, filePath: string, tx?: DatabaseTransaction): Promise<void> {
		await this.write(async (activeTx) => {
			await this.database
				.getClient({ tx: activeTx })
				.delete(this.table)
				.where(and(eq(this.table.libraryId, libraryId), eq(this.table.filePath, filePath), eq(this.table.source, SCAN_SOURCE)));
		}, tx);
	}

	/** Bulk delete of scan findings, chunked to SQLite's bound-variable limit (one statement per chunk). */
	async removeMany(libraryId: string, filePaths: readonly string[], tx?: DatabaseTransaction): Promise<void> {
		await this.write(async (activeTx) => {
			await forEachChunked(filePaths, async (chunk) => {
				await this.database
					.getClient({ tx: activeTx })
					.delete(this.table)
					.where(and(eq(this.table.libraryId, libraryId), eq(this.table.source, SCAN_SOURCE), inArray(this.table.filePath, chunk)));
			});
		}, tx);
	}

	/** Every scan finding of a library, whatever its status (pruning needs both). */
	async list(libraryId: string, tx?: DatabaseTransaction): Promise<ScanFindingItem[]> {
		return await this.database
			.getClient({ tx })
			.select({ filePath: this.table.filePath, fileName: this.table.fileName, reason: this.table.reason })
			.from(this.table)
			.where(and(eq(this.table.libraryId, libraryId), eq(this.table.source, SCAN_SOURCE)))
			.orderBy(this.table.filePath);
	}

	/** Active scan findings of a library: the files its scans could not ingest. */
	async countActiveScanFindings(libraryId: string): Promise<number> {
		return await this.database
			.getClient()
			.$count(this.table, and(eq(this.table.libraryId, libraryId), eq(this.table.source, SCAN_SOURCE), isNull(this.table.ignoredAt)));
	}

	/**
	 * Writes audit or decode findings. A row that already exists keeps its `ignoredAt`, so an
	 * ignored finding stays ignored when a later run finds it again; `updatedAt` marks it as
	 * seen by this run for `removeUnseen`.
	 */
	async upsertDerived(source: Exclude<ScanFindingSource, "scan">, findings: readonly DerivedFindingInput[]): Promise<void> {
		if (findings.length === 0) return;
		const now = new Date();

		await this.write(async () => {
			await forEachChunked(findings, async (chunk) => {
				await this.database
					.getClient()
					.insert(this.table)
					.values(chunk.map((finding) => ({ ...finding, source, createdAt: now, updatedAt: now })))
					.onConflictDoUpdate({
						target: [this.table.libraryId, this.table.filePath, this.table.source],
						set: {
							fileName: excludedColumn(this.table.fileName),
							reason: excludedColumn(this.table.reason),
							mediaFileId: excludedColumn(this.table.mediaFileId),
							detail: excludedColumn(this.table.detail),
							updatedAt: now,
						},
					});
			});
		});
	}

	/** Drops the findings of one source about media files a run checked and found clean. */
	async removeForMediaFiles(source: Exclude<ScanFindingSource, "scan">, mediaFileIds: readonly string[]): Promise<void> {
		await this.write(async () => {
			await forEachChunked(mediaFileIds, async (chunk) => {
				await this.database
					.getClient()
					.delete(this.table)
					.where(and(eq(this.table.source, source), inArray(this.table.mediaFileId, chunk)));
			});
		});
	}

	/**
	 * After a complete run: drops the findings of one source the run did not write again, so a
	 * file that is clean now (or was never reached again) leaves the queue. `libraryIds` limits
	 * the sweep to the libraries the run covered; omitted, it covers every library.
	 */
	async removeUnseen(source: Exclude<ScanFindingSource, "scan">, runStartedAt: Date, libraryIds?: readonly string[]): Promise<void> {
		const conditions = [eq(this.table.source, source), lt(this.table.updatedAt, runStartedAt)];
		if (libraryIds) conditions.push(inArray(this.table.libraryId, [...libraryIds]));

		await this.write(async () => {
			await this.database
				.getClient()
				.delete(this.table)
				.where(and(...conditions));
		});
	}

	/**
	 * Curator list: server-side paging, status/reason/library filters and a
	 * substring search over the path and name. `blocked` is a correlated probe
	 * on the blocked-path table, so filtering never loads the whole block list.
	 */
	async findCurationPage(query: CurationFindingsQuery): Promise<{ data: CurationFindingRow[]; total: number }> {
		const conditions: SQL[] = [];
		if (query.libraryId) conditions.push(eq(this.table.libraryId, query.libraryId));
		if (query.source) conditions.push(eq(this.table.source, query.source));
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
					source: this.table.source,
					reason: this.table.reason,
					mediaFileId: this.table.mediaFileId,
					detail: this.table.detail,
					ignored: this.table.ignoredAt,
				})
				.from(this.table)
				.where(where)
				.orderBy(this.table.libraryId, this.table.filePath, this.table.source)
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
				source: row.source,
				reason: row.reason,
				status: row.ignored === null ? "active" : "ignored",
				blocked: isBlockedPath(row.filePath, blockedByLibrary.get(row.libraryId) ?? []),
				mediaFileId: row.mediaFileId,
				detail: row.detail,
			})),
			total,
		};
	}

	/** The scan finding of a path: the file a curator can match or import. */
	async findByPath(libraryId: string, filePath: string): Promise<ScanFindingItem | null> {
		const [finding] = await this.database
			.getClient()
			.select({ filePath: this.table.filePath, fileName: this.table.fileName, reason: this.table.reason })
			.from(this.table)
			.where(and(eq(this.table.libraryId, libraryId), eq(this.table.filePath, filePath), eq(this.table.source, SCAN_SOURCE)))
			.limit(1);

		return finding ?? null;
	}

	/** Ignores findings of one source, or restores them when `ignored` is false. Resolves the paths that had a finding. */
	async setIgnored(libraryId: string, source: ScanFindingSource, filePaths: readonly string[], ignored: boolean): Promise<string[]> {
		const updated = await this.write(
			async () =>
				await this.database
					.getClient()
					.update(this.table)
					.set({ ignoredAt: ignored ? new Date() : null })
					.where(and(eq(this.table.libraryId, libraryId), eq(this.table.source, source), inArray(this.table.filePath, [...filePaths])))
					.returning({ filePath: this.table.filePath }),
		);

		return updated.map((row) => row.filePath);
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
