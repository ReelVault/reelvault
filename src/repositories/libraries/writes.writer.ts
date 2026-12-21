import type { FieldsConfig, FieldsQuery, SelectFields } from "@reelvault/sdk/common";
import { sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { parseStandardQuery } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { runInTransaction } from "@/integrations/drizzle-orm/query/transaction.utils";
import { hasEntry } from "@/utils/array/array.utils";
import type { LocalCreateLibrary, LocalLibraryWithRelations, LocalUpdateLibrary } from "@/utils/media/library.types";

import { clearStatsCaches, libraries } from "./libraries-tables.utils";
import type { LibraryStatsCaches } from "./libraries.types";
import { replacePaths } from "./paths.writer";
import { findById, invalidateActiveLibraryPaths } from "./reads.reader";

export interface LibraryCreateParams<F extends string> {
	values: LocalCreateLibrary;
	fields?: FieldsConfig<F> | undefined;
	tx?: DatabaseTransaction | undefined;
}

export interface LibraryUpdateParams {
	primaryId: string;
	values: LocalUpdateLibrary;
	tx?: DatabaseTransaction | undefined;
}

export async function createAndRead<F extends string>(caches: LibraryStatsCaches, body: LocalCreateLibrary, query?: FieldsQuery<F>) {
	const { fields } = parseStandardQuery(query);

	return await create(caches, { values: body, fields });
}

export async function updateAndRead<F extends string>(
	caches: LibraryStatsCaches,
	libraryId: string,
	body: LocalUpdateLibrary,
	query?: FieldsQuery<F>,
) {
	const { fields } = parseStandardQuery(query);
	await update(caches, { primaryId: libraryId, values: body });

	return await findById(caches, { primaryId: libraryId, fields });
}

export async function update(caches: LibraryStatsCaches, { primaryId, values, tx }: LibraryUpdateParams): Promise<void> {
	// Atomic: a path conflict / invalid path must not leave the library row
	// updated without its paths.
	await runInTransaction(tx, async (activeTx) => {
		const { paths, ...libraryValues } = values;
		if (hasEntry(libraryValues)) {
			await libraries.update({ primaryId, values: libraryValues, tx: activeTx });
		}

		if (paths !== undefined) {
			await replacePaths(primaryId, paths, activeTx);
		}
	});

	clearStatsCaches(caches);
	invalidateActiveLibraryPaths();
}

/**
 * Create a new library. Returns undefined when a concurrent request won the
 * race and the (name, type) row already exists — the service turns that
 * into a 409 instead of pretending the caller created it.
 */
export async function create<F extends string>(
	caches: LibraryStatsCaches,
	{
		values: {
			name,
			type,
			metadataStorageMode = "database",
			sidecarFlavor = "reelvault",
			trickplayStorageMode = null,
			metadataLanguage = null,
			scanTimeoutMinutes = null,
			icon = null,
			paths,
		},
		fields,
		tx,
	}: LibraryCreateParams<F>,
): Promise<SelectFields<LocalLibraryWithRelations, F> | undefined> {
	// Atomic: the library row and its paths must be created together.
	const result = await runInTransaction(tx, async (activeTx): Promise<SelectFields<LocalLibraryWithRelations, F> | undefined> => {
		// A new library goes after every ordered one, so it does not jump ahead of the administrator's order.
		const [next] = await activeTx
			.select({ position: sql<number>`coalesce(max(${schema.libraries.sortOrder}) + 1, 0)`.mapWith(Number) })
			.from(schema.libraries);
		const [inserted] = await libraries.insertReturning({
			values: {
				name,
				type,
				sortOrder: next?.position ?? 0,
				metadataStorageMode,
				sidecarFlavor,
				trickplayStorageMode,
				metadataLanguage,
				scanTimeoutMinutes,
				icon,
			},
			onConflict: "doNothing",
			tx: activeTx,
		});
		if (!inserted) return undefined;

		await replacePaths(inserted.id, paths, activeTx);

		return await findById(caches, {
			primaryId: inserted.id,
			fields,
			tx: activeTx,
		});
	});
	clearStatsCaches(caches);
	invalidateActiveLibraryPaths();

	return result;
}
