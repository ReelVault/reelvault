import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";

export type { DatabaseTransaction };

/** Runs several repository writes in one transaction, for services that must not depend on the database factory. */
export const unitOfWorkRepository = {
	async run<T>(work: (tx: DatabaseTransaction) => Promise<T>, options: { immediate?: boolean } = {}): Promise<T> {
		return await databaseFactory.transaction(work, options);
	},

	/**
	 * Runs a filesystem decision that must not interleave with a transaction:
	 * the work queues on the same write lock a transaction holds, so a shared
	 * artifact is never removed between another writer's check and its insert.
	 */
	async runWrite<T>(work: () => Promise<T>): Promise<T> {
		return await databaseFactory.runWrite(work);
	},
};
