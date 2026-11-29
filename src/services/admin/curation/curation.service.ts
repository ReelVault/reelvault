import { buildAdminPagination, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { mediaRepository } from "@/repositories/media-files.repository";
import { isBlockedPath, scanBlockedPathsRepository } from "@/repositories/scan-blocked-paths.repository";
import { type CurationFindingItem, type CurationFindingsQuery, scanFindingsRepository } from "@/repositories/scan-findings.repository";
import { recordAuditSafe } from "@/services/admin/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit-context.types";
import { getLibraryForScan } from "@/services/libraries/crud.service";
import { DomainError, errorCodeOf } from "@/utils/domain.errors";
import { mapLibraryType } from "@/utils/media-metadata.utils";
import { normalizePath } from "@/utils/path.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { assertMetadataForLibrary, CURATION_BULK_LIMIT, curatedIngest, getCuratedMetadata } from "./curated-match.service";
import { curatorLog } from "./curator.logger";

function tooManyIds(count: number): DomainError {
	return new DomainError("validation", "A curator action holds at most 50 paths", {
		code: "admin.curation.too_many_ids",
		params: { count, limit: CURATION_BULK_LIMIT },
	});
}

export interface CurationListQuery {
	libraryId?: string | undefined;
	status?: "active" | "ignored" | "all" | undefined;
	reason?: CurationFindingsQuery["reason"] | undefined;
	q?: string | undefined;
	blocked?: boolean | undefined;
	page?: number | undefined;
	limit?: number | undefined;
}

export interface CurationItemResult {
	id: string;
	ok: boolean;
	code?: string;
	mediaFileId?: string | null;
}

export interface CurationAction {
	libraryId: string;
	dryRun?: boolean | undefined;
	context?: AdminAuditContext | undefined;
	/** Test seam for side effects that leave the process during a match. */
	dependencies?: Parameters<typeof curatedIngest>[0]["dependencies"] | undefined;
}

/** Curator findings page — server-side paging, filters and search, with the blocked flag per row. */
export async function listFindings(
	query: CurationListQuery,
): Promise<{ page: number; limit: number; total: number; totalPages: number; hasMore: boolean; data: CurationFindingItem[] }> {
	return await runSafely(curatorLog, "listFindings", async () => {
		const pagination = resolvePageParams(query, { defaultLimit: 50 });
		const { data, total } = await scanFindingsRepository.findCurationPage({
			libraryId: query.libraryId,
			status: query.status,
			reason: query.reason,
			q: query.q,
			blocked: query.blocked,
			page: pagination.page,
			limit: pagination.limit,
		});

		return { ...buildAdminPagination({ total, ...pagination }), data };
	});
}

/** Matches one selection of findings to a single metadata id; each path reports its own outcome. */
export async function bulkMatchFindings(
	input: CurationAction & { filePaths: readonly string[]; metadataId: string },
): Promise<{ metadataId: string; results: CurationItemResult[] }> {
	return await runSafely(curatorLog, "bulkMatchFindings", async () => {
		if (input.filePaths.length > CURATION_BULK_LIMIT) {
			throw tooManyIds(input.filePaths.length);
		}

		const [library, metadata] = await Promise.all([
			getLibraryForScan(input.libraryId, { fields: "id,type" }),
			getCuratedMetadata(input.metadataId),
		]);
		assertMetadataForLibrary(metadata, mapLibraryType(library.type));
		const results: CurationItemResult[] = [];
		for (const filePath of new Set(input.filePaths)) {
			const finding = await scanFindingsRepository.findByPath(input.libraryId, filePath);
			if (!finding) {
				results.push({ id: filePath, ok: false, code: "admin.curation.finding_not_found" });
				continue;
			}
			const existing = await mediaRepository.findIdByFilePath(filePath);
			if (existing) {
				results.push({ id: filePath, ok: false, code: "admin.curation.duplicate_path" });
				continue;
			}
			if (input.dryRun === true) {
				results.push({ id: filePath, ok: true, mediaFileId: null });
				continue;
			}
			try {
				const imported = await curatedIngest({
					libraryId: input.libraryId,
					filePath,
					metadataId: input.metadataId,
					context: input.context,
					dependencies: input.dependencies,
				});
				results.push({ id: filePath, ok: true, mediaFileId: imported.mediaFileId });
			} catch (error) {
				results.push({ id: filePath, ok: false, code: errorCodeOf(error, "admin.curation.match_failed") });
			}
		}

		if (input.dryRun !== true) {
			recordAuditSafe(
				{
					action: "update",
					resourceType: "curation_match",
					resourceId: input.metadataId,
					after: { libraryId: input.libraryId, results },
					context: input.context,
				},
				curatorLog.logger,
			);
		}

		return { metadataId: input.metadataId, results };
	});
}

/** Blocks or unblocks exact paths and their descendants so future scans skip them. */
export async function setBlockedPaths(
	input: CurationAction & { paths: readonly string[]; blocked: boolean },
): Promise<{ results: CurationItemResult[]; changedPaths: string[] }> {
	return await runSafely(curatorLog, "setBlockedPaths", async () => {
		await getLibraryForScan(input.libraryId, { fields: "id" });
		const paths = [...new Set(input.paths.map(normalizePath))];
		if (paths.length > CURATION_BULK_LIMIT) {
			throw tooManyIds(paths.length);
		}

		const current = await scanBlockedPathsRepository.list(input.libraryId);
		const changedPaths = paths.filter((path) => input.blocked !== isBlockedPath(path, current));
		if (input.dryRun !== true) {
			if (input.blocked) await scanBlockedPathsRepository.addMany(input.libraryId, changedPaths);
			else await scanBlockedPathsRepository.removeMany(input.libraryId, changedPaths);
		}

		if (input.dryRun !== true) {
			recordAuditSafe(
				{
					action: "update",
					resourceType: "curation_block",
					resourceId: input.libraryId,
					after: { blocked: input.blocked, paths, changedPaths },
					context: input.context,
				},
				curatorLog.logger,
			);
		}

		return { results: paths.map((path) => ({ id: path, ok: true })), changedPaths };
	});
}
