import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

import type {
	BulkItemResult,
	BulkResult,
	CreateSubtitleRequest,
	PaginationQuery,
	Subtitle,
	SubtitleFilters,
	SubtitleProviderDownloadRequest,
	SubtitleProviderInfo,
	SubtitleProviderSearchRequest,
	SubtitleProviderSearchResponse,
	SubtitleSorting,
	UpdateSubtitleRequest,
} from "@reelvault/sdk/common";

import type { DefinedPage } from "@/integrations/drizzle-orm/query/pagination.utils";
import { subtitleContentCache } from "@/modules/subtitles/content/subtitle-content.cache";
import { type SubtitleContent, subtitleContentResolver } from "@/modules/subtitles/content/subtitle-content.resolver";
import { decodeSubtitleBytes } from "@/modules/subtitles/content/subtitle-encoding.utils";
import { subtitleExtractorService } from "@/modules/subtitles/extract/subtitle-extractor.service";
import { subtitleFileCleaner } from "@/modules/subtitles/files/subtitle-file.cleaner";
import { assertValidSubtitleSourcePath } from "@/modules/subtitles/files/subtitle-source-path.validator";
import { detectUploadedSubtitleFormat } from "@/modules/subtitles/files/subtitle-upload.utils";
import { subtitleInfoCache } from "@/modules/subtitles/info/subtitle-info.cache";
import { subtitleProviderService } from "@/plugins/capabilities/subtitle-provider.service";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { type SubtitleEntityWithFlags, subtitlesRepository } from "@/repositories/subtitles/subtitles.repository";
import {
	computeSubtitleUploadKey,
	resolveSubtitleUploadDirectory,
	writeSubtitleUploadManifest,
} from "@/services/subtitles/subtitle-upload-adoption.service";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { assertFound, bulkErrorCodeOf, DomainError } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { deleteFile, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { resolveSubtitleType, toPublicSubtitle } from "./subtitle.mapper";

export class SubtitlesService {
	readonly serviceName = "SubtitlesService";
	readonly logger = createLogger("SubtitlesService");

	async getAll(query?: PaginationQuery & SubtitleFilters & SubtitleSorting, viewerProfileId?: string): Promise<DefinedPage<Subtitle>> {
		return await runSafely(this, "getAll", async () => {
			// Set after the client's query is spread in, so a `contentRatingPolicy` key sent by a client is replaced, never read.
			const contentRatingPolicy = await contentRatingPolicyForProfile(viewerProfileId);
			const result = await subtitlesRepository.findPage({ ...query, contentRatingPolicy });

			return { ...result, data: result.data.map(toPublicSubtitle) };
		});
	}

	async getByMediaFileId(mediaFileId: string): Promise<Subtitle[]> {
		return await runSafely(this, "getByMediaFileId", async () => {
			const result = await subtitlesRepository.findByMediaFileId(mediaFileId);

			return result.map((item) => toPublicSubtitle(item));
		});
	}

	async getById(id: string): Promise<Subtitle> {
		return await runSafely(this, "getById", async () => await this.loadSubtitle(id, () => findSubtitle(id)));
	}

	/**
	 * The media file a subtitle belongs to, for access checks before its content is read.
	 * A cached info row already carries the id, so the check costs no database read;
	 * on a cache miss the info cache is loaded (and asserted) once, so the content
	 * read that follows reuses it instead of reading the row a second time. An
	 * embedded track whose media file is gone fails that load, but the access
	 * check must still run before the content read: fall back to the row read
	 * for the id and let `getContent` raise the media-file error after access.
	 */
	async getSubtitleMediaFileId(id: string): Promise<string> {
		return await runSafely(this, "getSubtitleMediaFileId", async () => {
			const cached = subtitleInfoCache.getCached(id);
			if (cached) return cached.mediaFileId;

			try {
				return (await subtitleInfoCache.getOrSet(id)).mediaFileId;
			} catch (error) {
				if (!isMissingMediaFile(error)) throw error;

				return (await this.loadSubtitle(id, () => findSubtitle(id))).mediaFileId;
			}
		});
	}

	async getProviders(): Promise<SubtitleProviderInfo[]> {
		return await runSafely(this, "getProviders", async () => {
			const disabled = await subtitleProviderService.disabledProviderIds();

			return pluginManager.getSubtitleProviderStatus().map((provider) => ({ ...provider, enabled: !disabled.has(provider.id) }));
		});
	}

	/** Turns a subtitle provider on or off; an off provider is not searched and cannot be downloaded from. */
	async setProviderEnabled(providerId: string, enabled: boolean): Promise<SubtitleProviderInfo> {
		return await runSafely(this, "setProviderEnabled", async () => {
			await subtitleProviderService.setEnabled(providerId, enabled);
			const updated = (await this.getProviders()).find((provider) => provider.id === providerId);
			assertFound(updated, "Subtitle provider", providerId);

			return updated;
		});
	}

	async searchProviders(body: SubtitleProviderSearchRequest): Promise<SubtitleProviderSearchResponse[]> {
		return await runSafely(this, "searchProviders", async () => await subtitleProviderService.search(body));
	}

	async downloadFromProvider(body: SubtitleProviderDownloadRequest): Promise<Subtitle> {
		return await runSafely(this, "downloadFromProvider", async () => {
			const subtitleId = await subtitleProviderService.download(body);
			const downloaded = await this.loadSubtitle(subtitleId, () => findSubtitle(subtitleId));
			invalidateResponseBodies();

			return downloaded;
		});
	}

	async getContent(id: string, signal?: AbortSignal): Promise<SubtitleContent> {
		return await runSafely(this, "getContent", async () => {
			throwIfAborted(signal);
			const info = await subtitleInfoCache.getOrSet(id);

			// The load is shared by every concurrent caller, so it runs without
			// one request's signal: that disconnect must not abort the extraction
			// the other callers are waiting on. The extraction's own deadline and
			// semaphore bound a load whose callers have all gone away.
			return await subtitleContentCache.getOrSet(id, info.revision, () => subtitleContentResolver.resolve(id, info));
		});
	}

	async create(body: CreateSubtitleRequest): Promise<Subtitle> {
		return await runSafely(this, "create", async () => {
			const type = resolveSubtitleType(body);
			if (body.sourcePath !== undefined) await assertValidSubtitleSourcePath(body.mediaFileId, body.sourcePath);
			const created = await this.loadSubtitle(body.mediaFileId, () => subtitlesRepository.createAndRead(body, type));
			invalidateResponseBodies();

			return created;
		});
	}

	/** Stores an SRT, WebVTT or ASS file as an external subtitle track of the media file; the stored copy is removed if the track cannot be created. */
	async upload(body: { mediaFileId: string; language: string; label?: string | undefined }, file: File): Promise<Subtitle> {
		return await runSafely(this, "upload", async () => {
			const text = await decodeSubtitleBytes(await file.bytes());
			const format = detectUploadedSubtitleFormat(file.name, text);
			if (!format) {
				throw new DomainError("validation", "Uploaded file is not a readable SRT, WebVTT or ASS subtitle", {
					code: "subtitle.invalid_upload",
				});
			}

			const mediaPaths = await mediaRepository.findPathsByIds([body.mediaFileId]);
			const media = mediaPaths.get(body.mediaFileId);
			assertFound(media, "MediaFile", body.mediaFileId);
			const filePath = normalizePath(resolve(media.filePath));
			const label = body.label ?? null;
			const identity = { filePath, language: body.language, label, format };
			const directory = resolveSubtitleUploadDirectory(identity);
			const fileName = `${crypto.randomUUID()}.${format}`;
			const storedPath = join(directory, fileName);

			// awaits: sequential — the directory must exist before the uploaded bytes are written
			await createDirectory(directory);
			await writeFileAtomic(storedPath, text, { durable: true });

			const createBody = {
				mediaFileId: body.mediaFileId,
				language: body.language,
				format,
				sourcePath: storedPath,
				...(body.label === undefined ? {} : { label: body.label }),
			};
			let createdEntity: Awaited<ReturnType<typeof subtitlesRepository.createAndRead>>;
			try {
				createdEntity = await subtitlesRepository.createAndRead(createBody, resolveSubtitleType(createBody));
			} catch (error) {
				await deleteFile(storedPath);
				throw error;
			}
			assertFound(createdEntity, "Subtitle", body.mediaFileId);
			// A second upload in the same language returns the existing row; leave it untouched.
			if (createdEntity.filePath !== storedPath) {
				await deleteFile(storedPath);
				throw new DomainError("conflict", "The media file already has an external subtitle in this language", {
					code: "subtitle.upload_conflict",
				});
			}

			const created = toPublicSubtitle(createdEntity);
			try {
				await writeSubtitleUploadManifest(directory, {
					version: 1,
					pathKey: computeSubtitleUploadKey(identity),
					filePath,
					language: body.language,
					label,
					format,
					fileName,
					contentHash: createHash("sha256").update(text).digest("hex"),
					size: Buffer.byteLength(text),
					subtitleId: created.id,
				});
				invalidateResponseBodies();

				return created;
			} catch (error) {
				await Promise.all([deleteFile(storedPath), subtitlesRepository.deleteAndReturn(createdEntity.id)]);
				invalidateResponseBodies();
				throw error;
			}
		});
	}

	async update(id: string, body: UpdateSubtitleRequest): Promise<Subtitle> {
		return await runSafely(this, "update", async () => {
			const previous = await findSubtitle(id);
			if (previous && body.sourcePath !== undefined) {
				await assertValidSubtitleSourcePath(body.mediaFileId ?? previous.mediaFileId, body.sourcePath);
			}
			// An in-flight extraction read the old row; let it settle before the VTT
			// is dropped, or it can rename the old cues back after the delete.
			await subtitleExtractorService.waitForInFlight(id);
			let previousMediaFilePath: string | null = null;
			if (previous) {
				previousMediaFilePath = (await mediaRepository.findForSubtitleExtraction(previous.mediaFileId))?.filePath ?? null;
			}

			const updatedEntity = await subtitlesRepository.updateAndRead(id, body);
			assertFound(updatedEntity, "Subtitle", id);
			// Invalidate after the write: a concurrent read between an earlier
			// invalidate and the commit would re-cache the old row for the full TTL.
			await subtitleInfoCache.invalidateAndWait(id);
			subtitleContentCache.invalidate(id);

			// The extracted VTT is keyed only by the subtitle id, but its cues depend
			// only on the media file, stream, type and source path — drop it when one
			// of those changed so the next content request re-extracts instead of
			// serving stale cues. A format edit needs no drop: the next serve reads
			// fresh info and refuses bitmap formats before extraction.
			const contentKeyChanged =
				previous === undefined ||
				previous.mediaFileId !== updatedEntity.mediaFileId ||
				previous.streamIndex !== updatedEntity.streamIndex ||
				previous.type !== updatedEntity.type ||
				previous.filePath !== updatedEntity.filePath;
			if (contentKeyChanged && previous && (previous.filePath !== updatedEntity.filePath || previous.type !== updatedEntity.type)) {
				// A replaced external file would otherwise leak on disk.
				await subtitleFileCleaner.deleteArtifacts(id, previous, previousMediaFilePath);
			} else if (contentKeyChanged) {
				await subtitleFileCleaner.deleteExtractedVtt(id, previousMediaFilePath);
			}

			// Cached subtitle lists/detail (60-300 s) must not outlive the write.
			invalidateResponseBodies();

			return toPublicSubtitle(updatedEntity);
		});
	}

	/** Removes the listed subtitles one after another; a failing id reports its code and the rest still go through. */
	async bulkDelete(ids: string[]): Promise<BulkResult> {
		return await runSafely(this, "bulkDelete", async () => {
			const results: BulkItemResult[] = [];
			let deletedAny = false;
			for (const id of new Set(ids)) {
				try {
					await this.deleteSubtitle(id, false);
					deletedAny = true;
					results.push({ id, status: "ok" });
				} catch (error) {
					results.push({ id, status: "error", code: bulkErrorCodeOf(error, "subtitle.delete_failed") });
				}
			}
			// One flush for the whole bulk, not one per id: another request can
			// read a stale body while the bulk runs, never after it returns.
			if (deletedAny) invalidateResponseBodies();

			const failed = results.filter((result) => result.status === "error").length;

			return { dryRun: false, summary: { ok: results.length - failed, failed, skipped: 0 }, results };
		});
	}

	async delete(id: string): Promise<{ success: true }> {
		return await this.deleteSubtitle(id, true);
	}

	/** Deletes one row and its artifacts; bulk callers pass `false` and flush the response cache once for the whole bulk. */
	private async deleteSubtitle(id: string, invalidateResponses: boolean): Promise<{ success: true }> {
		return await runSafely(this, "delete", async () => {
			// awaits: sequential — the cache and the in-flight extraction settle before the row is deleted
			await subtitleInfoCache.invalidateAndWait(id);
			// Wait for a concurrent extraction so it cannot rename the VTT back
			// after this delete removes it.
			await subtitleExtractorService.waitForInFlight(id);
			const subtitle = await subtitlesRepository.deleteAndReturn(id);
			assertFound(subtitle, "Subtitle", id);
			const mediaFilePath = (await mediaRepository.findForSubtitleExtraction(subtitle.mediaFileId))?.filePath ?? null;
			// awaits: sequential — the cache is invalidated after the artifacts are gone, so no read refills it from them
			await subtitleFileCleaner.deleteArtifacts(id, subtitle, mediaFilePath);
			// A content read can load the row between the first invalidation and
			// the delete; drop what that read cached after the row is gone.
			await subtitleInfoCache.invalidateAndWait(id);
			subtitleContentCache.invalidate(id);
			if (invalidateResponses) invalidateResponseBodies();

			return { success: true };
		});
	}

	/** Loads a subtitle row (asserting it exists under `id`) and maps it to the public contract. */
	private async loadSubtitle(id: string, load: () => Promise<SubtitleEntityWithFlags | null | undefined>): Promise<Subtitle> {
		const result = await load();
		assertFound(result, "Subtitle", id);

		return toPublicSubtitle(result);
	}
}

/** The info load asserts the subtitle first and an embedded track's media file second, so this error proves the subtitle exists. */
function isMissingMediaFile(error: unknown): boolean {
	return error instanceof DomainError && error.code === "entity.not_found" && error.params?.entityType === "Media file";
}

function findSubtitle(id: string): Promise<SubtitleEntityWithFlags | undefined> {
	return subtitlesRepository.findByPrimaryId({ primaryId: id });
}

export const subtitlesService = new SubtitlesService();
