import { asc, eq, inArray } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { defineRepository, defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { runInTransaction } from "@/integrations/drizzle-orm/query/transaction.utils";

const mediaChapters = defineTableAccess("mediaChapters", {
	primaryKeyColumn: "id",
});

/** A chapter as written by the producer; its order is already assigned. */
export interface ChapterWrite {
	title: string | null;
	startSeconds: number;
	endSeconds: number;
	index: number;
}

const overrides = {
	async findByMediaFileId(mediaFileId: string, tx?: DatabaseTransaction) {
		return await getMediaChaptersRepository().selectMany({
			where: eq(mediaChapters.table.mediaFileId, mediaFileId),
			orderBy: asc(mediaChapters.table.chapterIndex),
			tx,
		});
	},

	/** The chapters of several files in playback order — one read for the whole batch. */
	async findByMediaFileIds(mediaFileIds: readonly string[], tx?: DatabaseTransaction) {
		if (mediaFileIds.length === 0) return [];

		const [first] = mediaFileIds;
		const where =
			first !== undefined && mediaFileIds.length === 1
				? eq(mediaChapters.table.mediaFileId, first)
				: inArray(mediaChapters.table.mediaFileId, [...mediaFileIds]);

		return await getMediaChaptersRepository().selectMany({
			where,
			orderBy: asc(mediaChapters.table.chapterIndex),
			tx,
		});
	},

	/** Replaces the whole chapter list of one file: an empty list clears every prior row. With `created`, the media file row is new and cannot have chapters yet, so the delete (and the transaction, for an empty list) is skipped. */
	async replaceChaptersForMediaFile(
		mediaFileId: string,
		chapters: readonly ChapterWrite[],
		options?: { created?: boolean },
		tx?: DatabaseTransaction,
	) {
		if (options?.created && chapters.length === 0) return [];

		return await runInTransaction(tx, async (targetTx) => {
			if (!options?.created) {
				await getMediaChaptersRepository().delete({ where: eq(mediaChapters.table.mediaFileId, mediaFileId), tx: targetTx });
			}

			if (chapters.length === 0) return [];

			const records = chapters.map((chapter) => ({
				mediaFileId,
				title: chapter.title,
				startSeconds: chapter.startSeconds,
				endSeconds: chapter.endSeconds,
				chapterIndex: chapter.index,
			}));

			return await mapChunked(records, (recordChunk) =>
				databaseFactory.getClient({ tx: targetTx }).insert(mediaChapters.table).values(recordChunk).returning(),
			);
		});
	},
};

export const mediaChaptersRepository = defineRepository(mediaChapters, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getMediaChaptersRepository() {
	return mediaChaptersRepository;
}
