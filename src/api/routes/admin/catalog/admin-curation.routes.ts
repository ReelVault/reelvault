import {
	BulkResultSchemaWith,
	CurationBlockBodySchema,
	CurationBlockResultSchema,
	CurationCandidatesQuerySchema,
	CurationCandidatesResponseSchema,
	CurationDecodeCheckBodySchema,
	CurationFindingSchema,
	CurationFindingsQuerySchema,
	CurationIgnoreBodySchema,
	CurationImportBodySchema,
	CurationImportResultSchema,
	CurationItemResultSchema,
	CurationMatchBodySchema,
	CurationMatchResultSchema,
	OperationQueuedResponseSchema,
	PageResponseSchema,
} from "@reelvault/sdk/common";

import { LIBRARY_REFRESH_WINDOW_MS } from "@/api/api.constants";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { queueCurationAudit, queueCurationDecodeCheck } from "@/services/admin/curation/curation-runs.service";
import {
	bulkMatchFindings,
	getFindingCandidates,
	listFindings,
	setBlockedPaths,
	setFindingsIgnored,
} from "@/services/admin/curation/curation.service";
import { importFinding } from "@/services/admin/curation/import.service";

/** The ignore outcome: the shared bulk envelope over curation items (the SDK names the match and block envelopes only). */
const CurationIgnoreResultSchema = BulkResultSchemaWith(CurationItemResultSchema, {}, "CurationIgnoreResult");

/**
 * The curation queue: one server-paged list of everything that needs an
 * administrator — files scans could not ingest, suspect metadata matches from the
 * audit, and FFmpeg decode errors. Scan findings can be matched, imported or
 * blocked; any finding can be ignored. The audit and the decode check are queued
 * here and write their results into the same list. Mutations are audited.
 */
export const adminCurationRoutes = adminShell()
	.get("/curation/findings", async ({ query }) => await listFindings(query), {
		rateLimit: routeLimit("admin-curation-findings", 120),
		query: CurationFindingsQuerySchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: PageResponseSchema(CurationFindingSchema) },
		detail: {
			operationId: "listAdminCurationFindings",
			summary: "List curation findings",
			description:
				"List curation findings with server-side paging, library/status/source/reason/blocked filters and a substring search over the file path and name. `status` defaults to active; `blocked` marks paths a curator excluded from future scans.",
		},
	})
	.post("/curation/findings/bulk-match", async ({ body, actor }) => await bulkMatchFindings({ ...body, context: actor }), {
		rateLimit: routeLimit("admin-curation-match", 10),
		body: CurationMatchBodySchema,
		response: {
			...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
			200: CurationMatchResultSchema,
		},
		detail: {
			operationId: "bulkMatchAdminCurationFindings",
			summary: "Match up to 50 selected findings to one metadata title through the normal ingest path",
			description:
				"Match up to 50 selected findings to one metadata title through the normal ingest path. Each path reports its own result code; `dryRun: true` previews the selection without importing or auditing it.",
		},
	})
	.post("/curation/import", async ({ body, actor }) => await importFinding({ ...body, context: actor }), {
		rateLimit: routeLimit("admin-curation-import", 20),
		body: CurationImportBodySchema,
		response: {
			...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
			409: "error.response",
			200: CurationImportResultSchema,
		},
		detail: {
			operationId: "importAdminCuration",
			summary: "Import an unmatched file as a media file",
			description:
				"Import an unmatched file as a playable media file through the normal ingest and probe path, using an existing metadata id or creating a minimal title. The finding is kept until it is matched; an existing file at the path is refused.",
		},
	})
	.post("/curation/findings/bulk-block", async ({ body, actor }) => await setBlockedPaths({ ...body, context: actor }), {
		rateLimit: routeLimit("admin-curation-block", 20),
		body: CurationBlockBodySchema,
		response: {
			...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
			200: CurationBlockResultSchema,
		},
		detail: {
			operationId: "bulkBlockAdminCurationFindings",
			summary: "Block up to 50 files or directories for a library so later scans never ingest them, or unblock them",
			description:
				"Block up to 50 files or directories for a library so later scans never ingest them, or unblock them. A blocked path also covers its descendants; `dryRun: true` reports what would change without writing.",
		},
	})
	.post("/curation/findings/bulk-ignore", async ({ body, actor }) => await setFindingsIgnored({ ...body, context: actor }), {
		rateLimit: routeLimit("admin-curation-ignore", 120),
		body: CurationIgnoreBodySchema,
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: CurationIgnoreResultSchema },
		detail: {
			operationId: "bulkIgnoreAdminCurationFindings",
			summary: "Ignore curation findings until restored",
			description:
				"Ignore up to 50 findings of one source until they are restored (`ignored: false`). An ignored finding stays ignored through later scans, audits and decode checks; each path reports whether it had a finding.",
		},
	})
	.get("/curation/findings/candidates", async ({ query }) => await getFindingCandidates(query.libraryId, query.filePath), {
		rateLimit: routeLimit("admin-curation-candidates", 20),
		query: CurationCandidatesQuerySchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: CurationCandidatesResponseSchema },
		detail: {
			operationId: "listAdminCurationFindingsCandidates",
			summary: "Search the metadata providers for the title parsed from a scan finding's file name",
			description:
				"Search the metadata providers for the title parsed from a scan finding's file name. Runs only when requested, never during a scan.",
		},
	})
	.post("/curation/audit", async ({ status, actor }) => status(202, await queueCurationAudit(actor)), {
		rateLimit: routeLimit("admin-curation-audit", 10),
		response: { ...ROUTE_ERRORS.ADMIN, 202: OperationQueuedResponseSchema },
		detail: {
			operationId: "createAdminCurationAudit",
			summary: "Queue the metadata match audit over the whole catalog (sequel, year, title, season and episode mismatches)",
			description:
				"Queue the metadata match audit over the whole catalog (sequel, year, title, season and episode mismatches). Suspect files become `audit` findings; files that look right again leave the queue.",
		},
	})
	.post("/curation/decode-check", async ({ body, status, actor }) => status(202, await queueCurationDecodeCheck(body.libraryIds, actor)), {
		rateLimit: routeLimit("admin-curation-decode-check", 1, LIBRARY_REFRESH_WINDOW_MS),
		body: CurationDecodeCheckBodySchema,
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 202: OperationQueuedResponseSchema },
		detail: {
			operationId: "decodeCheckAdminCuration",
			summary: "Queue an FFmpeg full-decode check over the libraries' MKV files",
			description:
				"Queue an FFmpeg full-decode check over the libraries' MKV files. Files with decode errors become `decode` findings; files that decode cleanly again leave the queue.",
		},
	});
