import { sleep } from "bun";
import { asc, desc, eq, inArray, lt } from "drizzle-orm";
import { type DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { findOffsetPage } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import { DomainError } from "@/utils/domain.errors";

export type UpdateHistoryAction = "install" | "rollback";
export type UpdateHistoryTarget = "server" | "web";
export type UpdateHistoryStatus = "running" | "succeeded" | "failed" | "cancelled";

/** Rows removed per DELETE during a retention sweep — bounded so one write never grows without limit. */
const PRUNE_BATCH_SIZE = 500;

export interface UpdateHistoryStart {
	action: UpdateHistoryAction;
	target: UpdateHistoryTarget;
	fromVersion: string | null;
	toVersion: string;
	actorUserId: string | null;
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

	async findRunning() {
		return await this.database.getClient().select().from(this.table).where(eq(this.table.status, "running"));
	}

	/**
	 * Deletes runs older than `cutoff` in bounded batches. Each batch is read,
	 * deleted, then the loop yields so a long sweep cannot starve HTTP.
	 */
	async pruneOlderThan(cutoff: Date, batchSize = PRUNE_BATCH_SIZE): Promise<number> {
		let deleted = 0;
		for (;;) {
			const batch = await this.database
				.getClient()
				.select({ id: this.table.id })
				.from(this.table)
				.where(lt(this.table.startedAt, cutoff))
				.orderBy(asc(this.table.startedAt), asc(this.table.id))
				.limit(batchSize);
			if (batch.length === 0) break;

			const result = await this.database
				.getClient()
				.delete(this.table)
				.where(
					inArray(
						this.table.id,
						batch.map((row) => row.id),
					),
				);
			deleted += result.changes;
			if (result.changes === 0) break;

			// Hand the event loop back between batches so requests are not starved.
			await sleep(0);
		}

		return deleted;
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
