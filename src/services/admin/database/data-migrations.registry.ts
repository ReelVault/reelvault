import type { DataMigration } from "./data-migration.types";
import { watchlistToDefaultListMigration } from "./watchlist-to-default-list.data-migration";

/**
 * The ordered data migration steps for this release.
 *
 * Append new steps at the end, in the order they must copy; never reorder,
 * remove or edit a shipped step — its id is the completion marker recorded
 * in existing databases, and a changed copy needs a new step with a new id
 * (see the contract on `DataMigration`).
 */
export const DATA_MIGRATIONS: readonly DataMigration[] = [watchlistToDefaultListMigration];
