import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pruneBefore } from "@/integrations/drizzle-orm/query/table-access/prune.utils";

/**
 * Short-lived auth challenges (two-factor logins, trust cookies) written by the auth plugin.
 * Nothing deletes a row when its token expires: better-auth consumes one only when it is
 * presented again, so abandoned challenges would accumulate forever without this sweep.
 */
export const verificationsRepository = {
	table: schema.verifications,

	/** Removes expired challenges in bounded batches; returns how many rows went. */
	async deleteExpired(now: Date = new Date()): Promise<number> {
		return await pruneBefore({
			table: verificationsRepository.table,
			column: verificationsRepository.table.expiresAt,
			idColumn: verificationsRepository.table.id,
			cutoff: now,
		});
	},
};
