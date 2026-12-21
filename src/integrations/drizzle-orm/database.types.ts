import type { Database } from "bun:sqlite";

import type { InferSelectModel } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/bun-sqlite";

import type { schema } from "./database.schema";
import type { relations } from "./relations.schema";

export type DatabaseType = ReturnType<typeof drizzle<typeof relations, Database>>;

export type DatabaseTransaction = DatabaseType;

export interface DatabaseTransactionOptions {
	immediate?: boolean;
	/** Cancels only the wait for the write lock; a nested transaction already holds it. */
	signal?: AbortSignal | undefined;
}
type DatabaseSchema = typeof schema;

export type DatabaseTables = keyof DatabaseSchema;

export type InferTable<TTable extends DatabaseTables> = InferSelectModel<DatabaseSchema[TTable]>;
