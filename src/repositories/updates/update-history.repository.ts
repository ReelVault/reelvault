import { desc, eq, isNotNull } from "drizzle-orm";

import { type DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pruneBefore } from "@/integrations/drizzle-orm/query/table-access/prune.utils";
import { findOffsetPage } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import type { UpdateHistoryComponents } from "@/integrations/drizzle-orm/schemas/updates/update-history.schema";
import { DomainError } from "@/utils/errors/domain.errors";

export type UpdateHistoryAction = "install" | "rollback";
export type UpdateHistoryTarget = "server" | "web";
export type UpdateHistoryStatus = "running" | "succeeded" | "failed" | "cancelled";

export interface UpdateHistoryStart {
	action: UpdateHistoryAction;
	target: UpdateHistoryTarget;
	fromVersion: string | null;
	toVersion: string;
	actorUserId: string | null;
	/** Pre-update database backup linked to a server install or rollback. */
	backupFileName?: string | null;
	/** Both components of a combined install; omitted for a run of one component. */
	components?: UpdateHistoryComponents | null;
}

export interface UpdateHistoryOutcome {
	status: Exclude<UpdateHistoryStatus, "running">;
	errorMessage: string | null;
	finishedAt: Date;
}

export class UpdateHistoryRepository {
	readonly table = schema.updateHistory;
	private readonly database: Pick<DatabaseFactory, "getClient">;

	constructor(database: Pick<DatabaseFactory, "getClient"> = databaseFactory) {
		this.database = database;
	}

	/** Opens a run in the `running` state and returns its id. */
	async insert(run: UpdateHistoryStart, startedAt: Date): Promise<string> {
		const [row] = await this.database
			.getClient()
			.insert(this.table)
			.values({ ...run, status: "running", startedAt })
			.returning({ id: this.table.id });
		if (!row) throw new DomainError("internal", "The update history row was not written", { code: "update_history.row_missing" });

		return row.id;
	}

	async finish(id: string, outcome: UpdateHistoryOutcome): Promise<void> {
		await this.database.getClient().update(this.table).set(outcome).where(eq(this.table.id, id));
	}

	async setBackupFileName(id: string, backupFileName: string): Promise<void> {
		await this.database.getClient().update(this.table).set({ backupFileName }).where(eq(this.table.id, id));
	}

	async findRunning() {
		return await this.database.getClient().select().from(this.table).where(eq(this.table.status, "running"));
	}

	/** Pre-update backup names linked to install/rollback runs, so rotation never deletes a rollback point. */
	async listBackupFileNames(): Promise<string[]> {
		const rows = await this.database
			.getClient()
			.selectDistinct({ backupFileName: this.table.backupFileName })
			.from(this.table)
			.where(isNotNull(this.table.backupFileName));

		return rows.flatMap((row) => (row.backupFileName ? [row.backupFileName] : []));
	}

	/** Deletes runs older than `cutoff` in bounded batches. */
	async pruneOlderThan(cutoff: Date, batchSize?: number): Promise<number> {
		return await pruneBefore({
			table: this.table,
			column: this.table.startedAt,
			idColumn: this.table.id,
			cutoff,
			batchSize,
		});
	}

	/** Newest runs first; the total counts every run, not just the page. */
	async findPage({ limit, offset }: { limit: number; offset: number }) {
		return await findOffsetPage({
			access: { tableName: "update_history", primaryKeyColumn: this.table.id },
			orderBy: desc(this.table.startedAt),
			limit,
			offset,
			findMany: async (page) =>
				await this.database
					.getClient()
					.select()
					.from(this.table)
					.where(page.where)
					.orderBy(page.orderBy)
					.limit(page.limit)
					.offset(page.offset),
			count: () => this.database.getClient().$count(this.table),
		});
	}
}

export const updateHistoryRepository = new UpdateHistoryRepository();
