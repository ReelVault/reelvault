import { sql } from "drizzle-orm";

/**
 * A JSON id list bound as one parameter (`{ ids: JSON.stringify(ids) }`) and
 * expanded in SQL, so one prepared statement serves every id list of any size
 * instead of being rebuilt with a fresh `IN (...)` text per page.
 */
export const idListSubquery = sql`(SELECT value FROM json_each(${sql.placeholder("ids")}))`;
