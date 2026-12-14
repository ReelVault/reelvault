import { type SQL, sql } from "drizzle-orm";
import {
	type AnySQLiteColumn,
	index,
	integer,
	type ReferenceConfig,
	type SQLiteTableExtraConfigValue,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";

/** The proposed-insert row's value for `column` in an upsert conflict clause; the identifier comes from the schema, so a column rename follows automatically. */
export function excludedColumn(column: AnySQLiteColumn): SQL {
	return sql`excluded.${sql.identifier(column.name)}`;
}

export const idColumn = text("id")
	.primaryKey()
	.notNull()
	.$defaultFn(() => Bun.randomUUIDv7());

export function nullableTableRef(id: string, ref: ReferenceConfig["ref"], actions?: ReferenceConfig["actions"]) {
	return text(id).references(ref, { ...actions });
}

export function tableRef(id: string, ref: ReferenceConfig["ref"], actions?: ReferenceConfig["actions"]) {
	return nullableTableRef(id, ref, actions).notNull();
}

/**
 * Shared `id` + `stable_key` + nullable `image_id` column block for
 * image-owning named entities (companies, people).
 */
export function namedEntityImageColumns(imageRef: ReferenceConfig["ref"]) {
	return {
		id: idColumn,
		stableKey: text("stable_key").notNull(),
		imageId: nullableTableRef("image_id", imageRef, { onDelete: "set null" }),
	};
}

/** Unique stable-key + image FK indexes paired with {@link namedEntityImageColumns}. */
export function namedEntityImageIndexes(
	tableName: string,
	t: { stableKey: AnySQLiteColumn; imageId: AnySQLiteColumn },
): SQLiteTableExtraConfigValue[] {
	return [uniqueIndex(`${tableName}_stable_key_idx`).on(t.stableKey), index(`${tableName}_image_idx`).on(t.imageId)];
}

/** Shared `id` + `profile_id` + `media_file_id` cascade-FK block (downloads, playback progress). */
export function profileMediaFileRefs(refs: { profileId: ReferenceConfig["ref"]; mediaFileId: ReferenceConfig["ref"] }) {
	return {
		id: idColumn,
		profileId: tableRef("profile_id", refs.profileId, { onDelete: "cascade" }),
		mediaFileId: tableRef("media_file_id", refs.mediaFileId, { onDelete: "cascade" }),
	};
}

export const timestampColumns = {
	createdAt: integer("created_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
	updatedAt: integer("updated_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
};
