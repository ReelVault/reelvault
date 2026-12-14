import { join } from "node:path";
/** Migration folders ship in the drizzle-orm integration (`src/integrations/drizzle-orm/migrations`). */
export const MIGRATIONS_DIR = join(import.meta.dir, "..", "migrations");

/** The journal table Drizzle creates to record applied migrations. */
export const MIGRATIONS_TABLE_NAME = "__drizzle_migrations";

/** Recorded ids of pre-migration data repairs that have already run on this database. */
export const PRE_MIGRATION_REPAIRS_TABLE_NAME = "__pre_migration_repairs";
