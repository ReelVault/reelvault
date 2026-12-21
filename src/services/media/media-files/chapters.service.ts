import { type ChapterWrite, mediaChaptersRepository } from "@/repositories/media/media-chapters.repository";
import { invalidateResponseBodiesForPathPrefixes } from "@/utils/cache/response-body.cache";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { mediaFilesLog } from "./media-files.logger";

/** Cached GETs that embed a file's chapters and must be dropped when they change. */
const CHAPTER_READ_PATH_PREFIXES = ["/v1/playback-sessions/view/", "/v1/media-files/"] as const;

/** Replaces a file's whole chapter list after ingest or a technical refresh; an empty list clears it. */
export async function replaceChapters(
	mediaFileId: string,
	chapters: readonly ChapterWrite[],
	options?: { created?: boolean },
): Promise<void> {
	return await runSafely(mediaFilesLog, "replaceChapters", async () => {
		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, chapters, options);
		invalidateResponseBodiesForPathPrefixes(CHAPTER_READ_PATH_PREFIXES);
	});
}
