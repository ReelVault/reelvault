import { and, eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";

import { findFirst } from "./queries.reader";

/**
 * Local existence probe by exact title (or original title) and type.
 *
 * Two indexed seeks instead of `title = ? OR original_title = ?`: the OR had
 * one arm without an index, so SQLite scanned every title of the type. The
 * title arm is the usual hit; the original-title arm only runs on a miss.
 */
export async function findByTitleAndType(type: "movie" | "tv_show", title: string) {
	const fields = parseFields({ fields: "id,title,releaseDate,stableKey" });
	const byTitle = await findFirst({ where: and(eq(schema.metadata.type, type), eq(schema.metadata.title, title)), fields });
	if (byTitle) return byTitle;

	return await findFirst({ where: and(eq(schema.metadata.type, type), eq(schema.metadata.originalTitle, title)), fields });
}
