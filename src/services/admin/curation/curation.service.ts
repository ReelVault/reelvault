import {
	type BulkResult,
	type CurationBlockResult,
	type CurationCandidatesResponse,
	type CurationFinding,
	type CurationItemResult,
	type CurationMatchResult,
	type CurationSource,
	CurationSuspectSchema,
} from "@reelvault/sdk/common";
import { Value } from "@sinclair/typebox/value";

import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { parseFileName } from "@/modules/recognition/utils/recognition.utils";
import { providerService } from "@/plugins/capabilities/provider.service";
import { isBlockedPath, scanBlockedPathsRepository } from "@/repositories/libraries/scan-blocked-paths.repository";
import {
	type CurationFindingRow,
	type CurationFindingsQuery,
	scanFindingsRepository,
} from "@/repositories/libraries/scan-findings.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { getLibraryForScan } from "@/services/libraries/crud.service";
import { assertFound, bulkErrorCodeOf, DomainError } from "@/utils/errors/domain.errors";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { mapLibraryType } from "@/utils/media/media-metadata.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { assertMetadataForLibrary, curatedIngest, CURATION_BULK_LIMIT, getCuratedMetadata } from "./curated-match.service";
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
	source?: CurationFindingsQuery["source"] | undefined;
	reason?: CurationFindingsQuery["reason"] | undefined;
	q?: string | undefined;
	blocked?: boolean | undefined;
	page?: number | undefined;
	limit?: number | undefined;
}

/** The shared bulk summary for curation outcomes; dry-run previews (`wouldApply`) are not counted as applied. */
function bulkSummary(results: CurationItemResult[]): BulkResult["summary"] {
	const failed = results.filter((result) => result.status === "error").length;
	const applied = results.filter((result) => result.status === "ok").length;

	return { ok: applied, failed, skipped: 0 };
}

export interface CurationAction {
	libraryId: string;
	dryRun?: boolean | undefined;
	context?: AdminAuditContext | undefined;
	/** Test seam for side effects that leave the process during a match. */
	dependencies?: Parameters<typeof curatedIngest>[0]["dependencies"] | undefined;
}

/** The stored `detail` is written by the audit and decode runs; a row whose payload no longer parses shows without it. */
function parseDetail(detail: string | null): unknown {
	if (detail === null) return null;
	try {
		return JSON.parse(detail);
	} catch {
		return null;
	}
}

function toCurationFinding(row: CurationFindingRow): CurationFinding {
	const { detail, ...finding } = row;
	const payload = parseDetail(detail);

	return {
		...finding,
		suspect: row.source === "audit" && Value.Check(CurationSuspectSchema, payload) ? payload : null,
		decodeErrors: row.source === "decode" && typeof payload === "string" ? payload : null,
	};
}

/** Curator findings page — server-side paging, filters and search, with the blocked flag per row. */
export async function listFindings(
	query: CurationListQuery,
): Promise<{ page: number; limit: number; total: number; totalPages: number; hasMore: boolean; data: CurationFinding[] }> {
	return await runSafely(curatorLog, "listFindings", async () => {
		const pagination = resolvePageParams(query, { defaultLimit: 50 });
		const { data, total } = await scanFindingsRepository.findCurationPage({
			libraryId: query.libraryId,
			status: query.status,
			source: query.source,
			reason: query.reason,
			q: query.q,
			blocked: query.blocked,
			page: pagination.page,
			limit: pagination.limit,
		});

		return { ...createPageResponse({ total, pagination }), data: data.map((row) => toCurationFinding(row)) };
	});
}

/** Matches one selection of findings to a single metadata id; each path reports its own outcome. */
export async function bulkMatchFindings(
	input: CurationAction & { filePaths: readonly string[]; metadataId: string },
): Promise<CurationMatchResult> {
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
				results.push({ id: filePath, status: "error", code: "admin.curation.finding_not_found" });
				continue;
			}
			const existing = await mediaRepository.findIdByFilePath(filePath);
			if (existing) {
				results.push({ id: filePath, status: "error", code: "admin.curation.duplicate_path" });
				continue;
			}
			if (input.dryRun === true) {
				results.push({ id: filePath, status: "wouldApply", mediaFileId: null });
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
				results.push({ id: filePath, status: "ok", mediaFileId: imported.mediaFileId });
			} catch (error) {
				results.push({ id: filePath, status: "error", code: bulkErrorCodeOf(error, "admin.curation.match_failed") });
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

		return { dryRun: input.dryRun === true, summary: bulkSummary(results), metadataId: input.metadataId, results };
	});
}

/** Blocks or unblocks exact paths and their descendants so future scans skip them. */
export async function setBlockedPaths(
	input: CurationAction & { paths: readonly string[]; blocked: boolean },
): Promise<CurationBlockResult> {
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

		const results: CurationItemResult[] = paths.map((path) => ({ id: path, status: input.dryRun === true ? "wouldApply" : "ok" }));

		return { dryRun: input.dryRun === true, summary: bulkSummary(results), results, changedPaths };
	});
}

/** Ignores findings of one source until they are restored; each path reports whether it had a finding. */
export async function setFindingsIgnored(
	input: CurationAction & { source: CurationSource; filePaths: readonly string[]; ignored: boolean },
): Promise<BulkResult> {
	return await runSafely(curatorLog, "setFindingsIgnored", async () => {
		const filePaths = [...new Set(input.filePaths)];
		if (filePaths.length > CURATION_BULK_LIMIT) {
			throw tooManyIds(filePaths.length);
		}

		await getLibraryForScan(input.libraryId, { fields: "id" });
		const updated = new Set(await scanFindingsRepository.setIgnored(input.libraryId, input.source, filePaths, input.ignored));
		const results: CurationItemResult[] = filePaths.map((filePath) =>
			updated.has(filePath) ? { id: filePath, status: "ok" } : { id: filePath, status: "error", code: "admin.curation.finding_not_found" },
		);

		recordAuditSafe(
			{
				action: "update",
				resourceType: "curation_ignore",
				resourceId: input.libraryId,
				after: { source: input.source, ignored: input.ignored, paths: [...updated] },
				context: input.context,
			},
			curatorLog.logger,
		);

		return { dryRun: false, summary: bulkSummary(results), results };
	});
}

/** Searches the providers for the title parsed from a scan finding's file name. Runs on request only; only `no_metadata_match` findings are searched. */
export async function getFindingCandidates(libraryId: string, filePath: string): Promise<CurationCandidatesResponse> {
	return await runSafely(curatorLog, "getFindingCandidates", async () => {
		const [library, finding] = await Promise.all([
			getLibraryForScan(libraryId, { fields: "id,type" }),
			scanFindingsRepository.findByPath(libraryId, filePath),
		]);
		assertFound(finding, "Scan finding", filePath);

		const identity = parseFileName(finding.fileName);
		const searchTitle = identity?.title ?? null;
		const searchYear = identity?.year ?? null;
		if (finding.reason !== "no_metadata_match" || searchTitle === null) {
			return { searchTitle, searchYear, candidates: [] };
		}

		const candidates = await providerService.search({
			type: mapLibraryType(library.type),
			title: searchTitle,
			...(searchYear === null ? {} : { year: searchYear }),
		});

		return { searchTitle, searchYear, candidates };
	});
}
