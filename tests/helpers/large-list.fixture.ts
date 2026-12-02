import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertMovieMediaFile } from "./media.fixture";
import { insertMetadata, insertWatchedHistory, type TestClient } from "./rows.fixture";

/**
 * One row past 21 pages of the old 500-row rating probe: its 22nd page starts at
 * offset 10,500, above the 10,000-row pagination ceiling.
 */
export const LARGE_LIST_SIZE = 10_600;

/** SQLite binds one parameter per value; keep bulk inserts well under its limit. */
const INSERT_CHUNK = 250;

export function chunksOf<T>(values: readonly T[], size = INSERT_CHUNK): T[][] {
	const chunks: T[][] = [];
	for (let start = 0; start < values.length; start += size) chunks.push(values.slice(start, start + size));

	return chunks;
}

export interface LargeMovieCatalog {
	allMetadataIds: string[];
	allowedMetadataIds: string[];
}

/**
 * Rated movies alternating PG (allowed by the Kids/Capped policies) and R.
 * Ids are `large-movie-<index>` and the even indexes are the allowed ones.
 */
export async function insertLargeMovieCatalog(client: TestClient, size = LARGE_LIST_SIZE): Promise<LargeMovieCatalog> {
	const allMetadataIds: string[] = [];
	const allowedMetadataIds: string[] = [];

	for (let start = 0; start < size; start += INSERT_CHUNK) {
		const rows: Array<typeof schema.metadata.$inferInsert> = [];
		for (let index = start; index < Math.min(size, start + INSERT_CHUNK); index++) {
			const id = `large-movie-${index}`;
			const allowed = index % 2 === 0;
			allMetadataIds.push(id);
			if (allowed) allowedMetadataIds.push(id);
			rows.push({
				id,
				stableKey: id,
				title: `Large Movie ${index}`,
				type: "movie",
				releaseDate: "2020-01-01",
				contentRating: allowed ? "PG" : "R",
			});
		}

		await insertMetadata(client, rows);
	}

	return { allMetadataIds, allowedMetadataIds };
}

/**
 * Two rated movies with one media file each and `size` plays per profile,
 * alternating an allowed PG play and an R play. Returns the allowed play count.
 */
export async function insertLargeWatchedHistory(
	client: TestClient,
	profileIds: readonly string[],
	size = LARGE_LIST_SIZE,
): Promise<number> {
	const allowedFileId = await insertMovieMediaFile(client, "/media/large/allowed.mkv", "large-allowed");
	const blockedFileId = await insertMovieMediaFile(client, "/media/large/blocked.mkv", "large-blocked");
	await client.update(schema.metadata).set({ contentRating: "PG" }).where(eq(schema.metadata.id, "large-allowed"));
	await client.update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "large-blocked"));

	const base = Date.UTC(2026, 0, 1);
	const indexes = Array.from({ length: size }, (_, index) => index);
	for (const profileId of profileIds) {
		for (const chunk of chunksOf(indexes)) {
			await insertWatchedHistory(
				client,
				chunk.map((index) => ({
					mediaFileId: index % 2 === 0 ? allowedFileId : blockedFileId,
					profileId,
					durationWatched: 600,
					isFullWatch: false,
					watchedAt: new Date(base + index * 1_000),
					createdAt: new Date(base + index * 1_000),
					updatedAt: new Date(base + index * 1_000),
				})),
			);
		}
	}

	return Math.ceil(size / 2);
}
