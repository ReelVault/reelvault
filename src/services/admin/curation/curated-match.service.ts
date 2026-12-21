import type { ErrorCode, MediaIdentity } from "@reelvault/sdk/common";
import type { ProviderMetadataResult } from "@reelvault/sdk/plugin";

import type { ScanFindingReason } from "@/integrations/drizzle-orm/constants/scan-findings.constants";
import { createMediaFileProcessor, type MetadataMatch } from "@/modules/scanner/processing/media-file.processor";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { moviesRepository } from "@/repositories/catalog/movies.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { processTVShowMetadata } from "@/services/catalog/metadata/process/entries.service";
import { resolveLocalTVShow } from "@/services/catalog/metadata/process/lookup.service";
import type { MetadataProcessState } from "@/services/catalog/metadata/process/metadata-process.types";
import { type CreatedProviderMetadata, createFromProvider } from "@/services/catalog/metadata/providers/metadata-create.utils";
import { invalidateReadCaches } from "@/services/catalog/metadata/records/read-caches.utils";
import { getLibraryForScan } from "@/services/libraries/crud.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { createInFlightCache } from "@/utils/cache/memory.cache";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { mapLibraryType } from "@/utils/media/media-metadata.utils";
import { normalizeForMatching } from "@/utils/release/release-tags.constants";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { ingestMediaFileTask } from "@/workers/definitions/media/media-file-ingest.worker";
import { defaultDependencies } from "@/workers/definitions/media/media-file-ingest/dependencies.utils";
import type { MediaFileIngestTaskDependencies } from "@/workers/definitions/media/media-file-ingest/media-file-ingest.types";

import { curatorLog } from "./curator.logger";

/** Largest selection one curator action accepts; the route schema caps it too. */
export const CURATION_BULK_LIMIT = 50;

/**
 * The catalogued error code for each reason the ingest can skip a file. Explicit so a
 * new skip reason fails the build instead of producing an uncatalogued code at runtime.
 */
const CURATION_SKIP_CODES = {
	recognition_failed: "admin.curation.recognition_failed",
	type_mismatch: "admin.curation.type_mismatch",
	no_metadata_match: "admin.curation.no_metadata_match",
	probe_failed: "admin.curation.probe_failed",
	suspect_match: "admin.curation.suspect_match",
	decode_errors: "admin.curation.decode_errors",
} as const satisfies Record<ScanFindingReason, ErrorCode>;

interface CuratedMetadata {
	id: string;
	title: string;
	type: "movie" | "tv_show";
	releaseDate: string | null;
	stableKey: string | null;
}

function processState(): MetadataProcessState {
	return {
		logger: curatorLog.logger,
		// A curator import does not fetch artwork; it creates a playable record.
		enqueueImages: () => Promise.resolve(),
		enqueueManyImages: () => Promise.resolve(),
		baseMetadataProcesses: createInFlightCache<CreatedProviderMetadata>(),
		imageEnqueueProcesses: createInFlightCache<void>(),
	};
}

export async function getCuratedMetadata(metadataId: string): Promise<CuratedMetadata> {
	const metadata = await metadataRepository.findByIdForRead(metadataId, { fields: "id,title,type,releaseDate,stableKey" });
	assertFound(
		metadata,
		"Metadata",
		metadataId,
		() =>
			new DomainError("not_found", `Metadata not found: ${metadataId}`, {
				code: "admin.curation.metadata_not_found",
				params: { metadataId },
			}),
	);

	return metadata;
}

/** A title from another library type cannot be used as the match for these files. */
export function assertMetadataForLibrary(metadata: CuratedMetadata, libraryType: "movie" | "tv_show"): void {
	if (metadata.type === libraryType) return;

	throw new DomainError("validation", "Metadata type does not match the library", {
		code: "admin.curation.foreign_metadata",
		params: { metadataId: metadata.id, libraryType },
	});
}

/** Minimal offline title: deterministic external id so two imports of the same name reuse it. */
export async function createMinimalMetadata(
	type: "movie" | "tv_show",
	title: string,
	context?: AdminAuditContext,
): Promise<CuratedMetadata> {
	const externalId = `manual:${normalizeForMatching(title).replaceAll(" ", "-") || "untitled"}`;
	const created = await createFromProvider({
		type,
		providerName: "manual",
		providerMetadata: { externalId, title, releaseDate: "" },
		matchScore: 1,
		providers: [{ providerId: "manual", externalId }],
	});

	invalidateReadCaches();
	pluginEventBus.publish("metadata.saved", { metadataId: created.metadataId });
	recordAuditSafe(
		{
			action: "create",
			resourceType: "metadata",
			resourceId: created.metadataId,
			after: { title, type, externalId },
			context,
		},
		curatorLog.logger,
	);

	return await getCuratedMetadata(created.metadataId);
}

async function resolveMatch(metadata: CuratedMetadata, parsed: MediaIdentity): Promise<MetadataMatch | undefined> {
	const state = processState();
	if (metadata.type === "movie") {
		const movie = await moviesRepository.findOrCreateByMetadataId({
			metadataId: metadata.id,
			metadataStableKey: metadata.stableKey,
		});

		return movie ? { metadataId: metadata.id, movieId: movie.id, episodeId: null } : undefined;
	}

	const local = await resolveLocalTVShow(state, { existing: metadata, parsed });
	if (local) return local;

	// A minimal record has a provider link, but a hand-created title may not:
	// synthesize one so season and episode rows still get stable identities.
	const link = await metadataRepository.findFirstProviderLink(metadata.id);
	const providers = link ? [{ providerId: link.name, externalId: link.externalId }] : [{ providerId: "manual", externalId: metadata.id }];
	const pseudoMetadata: ProviderMetadataResult = {
		externalId: providers[0]?.externalId ?? metadata.id,
		title: metadata.title,
		releaseDate: metadata.releaseDate ?? "",
	};

	return await processTVShowMetadata(state, metadata.id, parsed, pseudoMetadata, {
		metadataStableKey: metadata.stableKey,
		providers,
	});
}

export interface CuratedIngestInput {
	libraryId: string;
	filePath: string;
	metadataId: string;
	/** DEC-01: a manual import keeps the finding; a bulk match consumes it. */
	keepFinding?: boolean | undefined;
	context?: AdminAuditContext | undefined;
	/** Test seam for side effects that leave the process (worker queues, sidecars, plugin events). */
	dependencies?: Partial<MediaFileIngestTaskDependencies> | undefined;
}

/**
 * Runs the normal ingest/probe path with the curator's metadata pinned, so the
 * created media file is identical to one the scanner would have imported.
 */
export async function curatedIngest(input: CuratedIngestInput): Promise<{ mediaFileId: string | null; created: boolean }> {
	return await runSafely(curatorLog, "curatedIngest", async () => {
		const library = await getLibraryForScan(input.libraryId, { fields: "id,type" });
		const libraryType = mapLibraryType(library.type);
		const metadata = await getCuratedMetadata(input.metadataId);
		assertMetadataForLibrary(metadata, libraryType);
		const processor = createMediaFileProcessor({
			checkMetadata: async ({ parsed }) => await resolveMatch(metadata, parsed),
		});

		const result = await ingestMediaFileTask(
			{ libraryId: input.libraryId, libraryType, filePath: input.filePath, fromFinding: true },
			{},
			{
				...defaultDependencies,
				processFile: (type, filePath, skipExistingLookup, options) => processor.process(type, filePath, skipExistingLookup, options),
				...(input.keepFinding === true ? { deleteScanFinding: () => Promise.resolve() } : {}),
				...input.dependencies,
			},
		);

		if (result.skipReason) {
			throw new DomainError("validation", `Curated import skipped: ${result.skipReason}`, {
				code: CURATION_SKIP_CODES[result.skipReason],
				params: { filePath: input.filePath },
			});
		}

		return { mediaFileId: result.mediaFileId, created: result.created };
	});
}
