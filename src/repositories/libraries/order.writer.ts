import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { runInTransaction } from "@/integrations/drizzle-orm/query/transaction.utils";
import { DomainError } from "@/utils/errors/domain.errors";

/**
 * Stores the library order: each id's index in `libraryIds` becomes its sortOrder.
 * The list must name every library exactly once, so the order is total and no
 * library keeps a position from an earlier order. The checks and the writes run
 * in one transaction, so a library created meanwhile cannot slip past the check.
 */
export async function writeOrder(libraryIds: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	await runInTransaction(tx, async (activeTx) => {
		const existingIds = new Set((await activeTx.select({ id: schema.libraries.id }).from(schema.libraries)).map((row) => row.id));
		const requestedIds = new Set(libraryIds);

		if (requestedIds.size !== libraryIds.length) {
			throw new DomainError("validation", "The library order names a library more than once", { code: "library.order_duplicate" });
		}
		const unknownId = libraryIds.find((libraryId) => !existingIds.has(libraryId));
		if (unknownId !== undefined) {
			throw new DomainError("validation", `The library order names an unknown library ${unknownId}`, {
				code: "library.order_unknown",
			});
		}
		if (requestedIds.size !== existingIds.size) {
			throw new DomainError("validation", "The library order does not name every library", { code: "library.order_incomplete" });
		}

		for (const [sortOrder, libraryId] of libraryIds.entries()) {
			await activeTx.update(schema.libraries).set({ sortOrder }).where(eq(schema.libraries.id, libraryId));
		}
	});
}
