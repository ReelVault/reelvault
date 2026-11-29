import { and, asc, desc, eq } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

/** The media file a manual viewing attaches to, with the fields the write needs. */
export interface TitleMediaFile {
	id: string;
	duration: number | null;
	episodeId: string | null;
}

/** Whether the title still exists in the catalog. */
export async function titleExists(metadataId: string): Promise<boolean> {
	const [row] = await databaseFactory
		.getClient()
		.select({ id: schema.metadata.id })
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId))
		.limit(1);

	return row !== undefined;
}

/**
 * A title's media file: the requested one when given, otherwise its default
 * (or oldest) file, so "add a viewing" works without picking a file.
 */
export async function findMediaFileForTitle(
	metadataId: string,
	mediaFileId?: string,
	episodeId?: string,
): Promise<TitleMediaFile | undefined> {
	const conditions = [eq(schema.mediaFiles.metadataId, metadataId)];
	if (mediaFileId) conditions.push(eq(schema.mediaFiles.id, mediaFileId));
	if (episodeId) conditions.push(eq(schema.mediaFiles.episodeId, episodeId));

	const [row] = await databaseFactory
		.getClient()
		.select({ id: schema.mediaFiles.id, duration: schema.mediaFiles.duration, episodeId: schema.mediaFiles.episodeId })
		.from(schema.mediaFiles)
		.where(and(...conditions))
		.orderBy(desc(schema.mediaFiles.isDefault), asc(schema.mediaFiles.createdAt), asc(schema.mediaFiles.id))
		.limit(1);

	return row;
}

/** Every viewing of a title by one profile, for clearing the whole watched state. */
export async function findViewingsForTitle(
	profileId: string,
	metadataId: string,
): Promise<Array<{ id: string; mediaFileId: string; watchedAt: Date; durationWatched: number | null; isFullWatch: boolean }>> {
	return await databaseFactory
		.getClient()
		.select({
			id: schema.watchedHistory.id,
			mediaFileId: schema.watchedHistory.mediaFileId,
			watchedAt: schema.watchedHistory.watchedAt,
			durationWatched: schema.watchedHistory.durationWatched,
			isFullWatch: schema.watchedHistory.isFullWatch,
		})
		.from(schema.watchedHistory)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
		.where(and(eq(schema.watchedHistory.profileId, profileId), eq(schema.mediaFiles.metadataId, metadataId)));
}

/** A viewing row owned by the profile and attached to this title, for scoped removal. */
export async function findViewingForTitle(
	profileId: string,
	metadataId: string,
	historyId: string,
): Promise<{ id: string; mediaFileId: string; watchedAt: Date; durationWatched: number | null; isFullWatch: boolean } | undefined> {
	const [row] = await databaseFactory
		.getClient()
		.select({
			id: schema.watchedHistory.id,
			mediaFileId: schema.watchedHistory.mediaFileId,
			watchedAt: schema.watchedHistory.watchedAt,
			durationWatched: schema.watchedHistory.durationWatched,
			isFullWatch: schema.watchedHistory.isFullWatch,
		})
		.from(schema.watchedHistory)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
		.where(
			and(
				eq(schema.watchedHistory.id, historyId),
				eq(schema.watchedHistory.profileId, profileId),
				eq(schema.mediaFiles.metadataId, metadataId),
			),
		)
		.limit(1);

	return row;
}
