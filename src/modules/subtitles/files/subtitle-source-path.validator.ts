import { dirname, extname, isAbsolute, resolve } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { SIDECAR_SUBTITLE_EXTENSIONS } from "@/modules/scanner/processing/sidecar-subtitles.utils";
import { decodeSubtitleBytes } from "@/modules/subtitles/content/subtitle-encoding.utils";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { resolveConfinedLibraryFilePath } from "@/services/libraries/libraries.utils";
import { withTimeout } from "@/utils/async/promise.utils";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { isSubpath, normalizePath, resolveConfinedRealPath } from "@/utils/filesystem/path.utils";

import { detectSubtitleText } from "./subtitle-upload.utils";

const SNIFF_BYTES = 8 * 1024;
const SIDECAR_DETECTED_FORMATS: Readonly<Record<string, string>> = {
	srt: "srt",
	ass: "ass",
	ssa: "ass",
};

function invalidSource(message: string, cause?: unknown): DomainError {
	return new DomainError("validation", message, {
		code: "subtitle.source_invalid",
		...(cause === undefined ? {} : { cause }),
	});
}

/**
 * A subtitle source is either inside the managed subtitles folder or a text
 * sidecar beside the video of an active library root. The content route already
 * confines reads; refusing an arbitrary text file at write time keeps an
 * administrator from attaching one in the first place.
 */
export async function assertValidSubtitleSourcePath(mediaFileId: string, sourcePath: string): Promise<void> {
	if (sourcePath.includes("\0") || !isAbsolute(sourcePath)) {
		throw invalidSource("Subtitle source path must be an absolute path");
	}
	const target = normalizePath(resolve(sourcePath));
	const subtitlesRoot = normalizePath(resolve(serverConfig.paths.subtitles));
	if (isSubpath(target, subtitlesRoot)) {
		const stats = await getFileStats(target);
		if (stats) {
			const confined = await resolveConfinedRealPath(target, [subtitlesRoot]);
			if (confined.status === "escaped") throw invalidSource("Subtitle source path leaves the subtitles folder");
		}

		return;
	}

	const media = (await mediaRepository.findPathsByIds([mediaFileId])).get(mediaFileId);
	assertFound(media, "MediaFile", mediaFileId);
	if (!(await resolveConfinedLibraryFilePath(media.filePath))) {
		throw invalidSource("Sidecar subtitle must belong to a library media file");
	}
	const mediaPath = normalizePath(resolve(media.filePath));
	const sidecarDirectory = dirname(mediaPath);
	if (dirname(target) !== sidecarDirectory) {
		throw invalidSource("Subtitle source outside the managed folder must be a sidecar beside its video");
	}
	const extension = extname(target).slice(1).toLowerCase();
	if (!SIDECAR_SUBTITLE_EXTENSIONS.has(extension)) {
		throw invalidSource("Sidecar subtitle must use a supported sidecar extension");
	}
	const stats = await getFileStats(target);
	if (!stats?.isFile() || stats.size > serverConfig.plugins.subtitles.maxSizeBytes) {
		throw invalidSource("Sidecar subtitle must be a readable file within the subtitle size limit");
	}
	const confined = await resolveConfinedRealPath(target, [sidecarDirectory]);
	if (confined.status !== "confined") throw invalidSource("Sidecar subtitle must stay beside its video");
	let head: Uint8Array;
	try {
		head = await withTimeout(
			Bun.file(confined.path).slice(0, Math.min(stats.size, SNIFF_BYTES)).bytes(),
			FS_STAT_TIMEOUT_MS,
			"sniff subtitle sidecar",
		);
	} catch (error) {
		throw invalidSource("Sidecar subtitle could not be read", error);
	}
	const detected = detectSubtitleText(await decodeSubtitleBytes(head));
	if (!detected || SIDECAR_DETECTED_FORMATS[extension] !== detected) {
		throw invalidSource("Sidecar subtitle content does not match its extension");
	}
}
