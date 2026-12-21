import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMediaFiles, insertMetadata, insertMetadataCast, insertMovies, insertPeople, type TestClient } from "./rows.fixture";

/** A movie title with one media file per entry; `duration` drives the runtime summary. */
export async function seedRuntimeTitle(
	client: TestClient,
	metadataId: string,
	files: ReadonlyArray<{ id: string; duration: number | null }>,
): Promise<void> {
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Library", type: "movies" }).onConflictDoNothing();
	await insertMetadata(client, { id: metadataId, stableKey: metadataId, title: metadataId, type: "movie", releaseDate: "2020-01-01" });
	await insertMovies(client, { id: `movie-${metadataId}`, stableKey: `movie-${metadataId}`, metadataId });
	if (files.length === 0) return;

	await insertMediaFiles(
		client,
		files.map((file) => ({
			id: file.id,
			libraryId: "lib-1",
			metadataId,
			movieId: `movie-${metadataId}`,
			fileName: `${file.id}.mkv`,
			filePath: `/media/${file.id}.mkv`,
			duration: file.duration,
			isEnabled: true,
		})),
	);
}

/** A movie title with the given cast rows, in their provider sort order. */
export async function seedCastTitle(
	client: TestClient,
	metadataId: string,
	credits: ReadonlyArray<{ personId: string; sortOrder: number }>,
): Promise<void> {
	await insertMetadata(client, { id: metadataId, stableKey: metadataId, title: metadataId, type: "movie", releaseDate: "2020-01-01" });
	if (credits.length === 0) return;

	await insertPeople(
		client,
		credits.map((credit) => ({ id: credit.personId, stableKey: credit.personId, name: credit.personId })),
	);
	await insertMetadataCast(
		client,
		credits.map((credit) => ({ metadataId, personId: credit.personId, role: "Actor", sortOrder: credit.sortOrder })),
	);
}
