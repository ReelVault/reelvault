import { basename, dirname, resolve } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { subtitleExtractorService } from "@/modules/subtitles/extract/subtitle-extractor.service";
import { detectSubtitleText } from "@/modules/subtitles/files/subtitle-upload.utils";
import type { SubtitleContentInfo } from "@/modules/subtitles/info/subtitle-info.cache";
import { resolveConfinedLibraryFilePath } from "@/services/libraries/libraries.utils";
import { withTimeout } from "@/utils/async/promise.utils";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { resolveConfinedRealPath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { decodeSubtitleBytes } from "./subtitle-encoding.utils";
import { isBitmapSubtitleFormat } from "./subtitle-formats.utils";

export interface SubtitleContent {
	contentType: string;
	file: Blob;
}

interface ServiceDependencies {
	readExternalContent: (info: SubtitleContentInfo) => Promise<SubtitleContent | null>;
	resolveMediaFilePath: (filePath: string) => Promise<string | undefined>;
	extractEmbeddedContent: (
		id: string,
		mediaFilePath: string,
		streamIndex: number | null,
		signal?: AbortSignal,
	) => Promise<SubtitleContent | null>;
}

const defaultDependencies: ServiceDependencies = {
	readExternalContent: (info) => readExternalSubtitle(info, serverConfig.paths.subtitles),
	resolveMediaFilePath: (filePath) => resolveConfinedLibraryFilePath(filePath),
	extractEmbeddedContent: (id, mediaFilePath, streamIndex, signal) =>
		subtitleExtractorService.extractToVtt(id, mediaFilePath, streamIndex, signal),
};

const SUBTITLE_SNIFF_BYTES = 8 * 1024;
const SUBTITLE_SNIFF_DECODER = new TextDecoder();

/** Reads the stored file of an external subtitle, or null when it is missing or resolves outside the servable folders. */
export async function readExternalSubtitle(info: SubtitleContentInfo, subtitlesRoot: string): Promise<SubtitleContent | null> {
	if (!info.filePath) return null;

	const roots = [subtitlesRoot];
	if (info.mediaFilePath) roots.push(dirname(resolve(info.mediaFilePath)));
	const real = await resolveConfinedRealPath(info.filePath, roots);
	if (real.status !== "confined") return null;

	const stats = await getFileStats(real.path);
	if (!stats?.isFile() || stats.size > serverConfig.plugins.subtitles.maxSizeBytes) return null;

	const source = Bun.file(real.path);
	const text = await decodeSubtitleBytes(await withTimeout(source.bytes(), FS_STAT_TIMEOUT_MS, "read subtitle content"));

	return {
		contentType: info.format === "vtt" ? "text/vtt" : "text/plain; charset=utf-8",
		file: new File([text], basename(real.path), { lastModified: stats.mtimeMs }),
	};
}

/** The served content type comes from the bytes, never from the stored header alone. */
async function sniffedContentType(file: Blob): Promise<string | null> {
	try {
		const head = await withTimeout(file.slice(0, SUBTITLE_SNIFF_BYTES).bytes(), FS_STAT_TIMEOUT_MS, "sniff subtitle content");
		const format = detectSubtitleText(SUBTITLE_SNIFF_DECODER.decode(head));
		if (!format) return null;

		return format === "vtt" ? "text/vtt" : "text/plain; charset=utf-8";
	} catch {
		return null;
	}
}

async function validateSubtitleContent(content: SubtitleContent | null): Promise<SubtitleContent | null> {
	if (!content) return null;

	const contentType = await sniffedContentType(content.file);
	if (!contentType) return null;

	return { ...content, contentType };
}

export class SubtitleContentResolver {
	readonly serviceName = "SubtitleContentResolver";
	readonly logger = createLogger("SubtitleContentResolver");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async resolve(id: string, info: SubtitleContentInfo, signal?: AbortSignal): Promise<SubtitleContent> {
		if (info.type === "external") {
			const content = await validateSubtitleContent(await this.dependencies.readExternalContent(info));
			assertFound(content, "Subtitle content", id);

			return content;
		}

		if (info.type === "embedded" && isBitmapSubtitleFormat(info.format)) {
			throw new DomainError("validation", "Image-based subtitles cannot be served as text", {
				code: "subtitle.bitmap_unsupported",
				params: { subtitleId: id, format: info.format },
			});
		}

		if (info.type === "embedded" && info.mediaFilePath) {
			const mediaFilePath = await this.dependencies.resolveMediaFilePath(info.mediaFilePath);
			let content: SubtitleContent | null = null;
			if (mediaFilePath) {
				const extracted = await this.dependencies.extractEmbeddedContent(id, mediaFilePath, info.streamIndex, signal);
				content = await validateSubtitleContent(extracted);
			}
			assertFound(content, "Subtitle content", id);

			return content;
		}

		throw new DomainError("not_found", `Subtitle content for ${id} was not found`, { code: "subtitle.not_found" });
	}
}

export const subtitleContentResolver = new SubtitleContentResolver();
