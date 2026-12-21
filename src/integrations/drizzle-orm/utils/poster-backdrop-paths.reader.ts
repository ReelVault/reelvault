import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { createPreparedQuery } from "@/integrations/drizzle-orm/query/prepared-queries.utils";

import { metadataImageOn } from "./join-conditions.utils";

/** One prepared statement for both title paths; PK order makes the first row per type the old per-type `LIMIT 1` winner. */
const preparedPosterAndBackdropPaths = createPreparedQuery((client: ReturnType<typeof databaseFactory.getClient>) =>
	client
		.select({ imageType: schema.metadataImages.imageType, localPath: schema.images.localPath })
		.from(schema.metadataImages)
		.innerJoin(schema.images, metadataImageOn)
		.where(
			and(
				eq(schema.metadataImages.metadataId, sql.placeholder("metadataId")),
				inArray(schema.metadataImages.imageType, ["poster", "backdrop"]),
			),
		)
		.orderBy(asc(schema.metadataImages.imageType), asc(schema.metadataImages.imageId))
		.prepare(),
);

/** The exported artwork a title holds today, per kind. */
export interface PosterAndBackdropPaths {
	readonly poster: string | undefined;
	readonly backdrop: string | undefined;
}

/** Both title artwork paths in one statement; the first row per type wins. */
export async function selectPosterAndBackdropPaths(metadataId: string, tx?: DatabaseTransaction): Promise<PosterAndBackdropPaths> {
	const rows = await preparedPosterAndBackdropPaths(databaseFactory.getClient({ tx })).execute({ metadataId });
	let poster: string | undefined;
	let backdrop: string | undefined;
	for (const row of rows) {
		if (row.imageType === "poster" && poster === undefined) poster = row.localPath;
		else if (row.imageType === "backdrop" && backdrop === undefined) backdrop = row.localPath;
	}

	return { poster, backdrop };
}
