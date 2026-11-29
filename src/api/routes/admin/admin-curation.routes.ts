import {
	CurationBlockBodySchema,
	CurationBlockResultSchema,
	CurationFindingSchema,
	CurationFindingsQuerySchema,
	CurationImportBodySchema,
	CurationImportResultSchema,
	CurationMatchBodySchema,
	CurationMatchResultSchema,
	PaginatedResponseSchema,
	ProjectedResponseSchema,
} from "@reelvault/sdk/common";
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { bulkMatchFindings, listFindings, setBlockedPaths } from "@/services/admin/curation/curation.service";
import { importFinding } from "@/services/admin/curation/import.service";
import { adminShell } from "./admin-shell.routes";

/**
 * Curator endpoints over scan findings: a server-paged report, a bounded bulk
 * match to one title, a manual import that keeps the finding, and blocked paths
 * that future scans skip. Mutations are audited.
 */
export const adminCurationRoutes = adminShell({ tags: ["Admin"] })
	.get("/curation/findings", async ({ query }) => await listFindings(query), {
		rateLimit: routeLimit("admin-curation-findings", 120),
		query: CurationFindingsQuerySchema,
		response: { ...ROUTE_ERRORS.ADMIN, 200: PaginatedResponseSchema(ProjectedResponseSchema(CurationFindingSchema)) },
		detail: {
			description:
				"List scan findings with server-side paging, library/status/reason/blocked filters and a substring search over the file path and name. `status` defaults to active; `blocked` marks paths a curator excluded from future scans.",
		},
	})
	.post(
		"/curation/findings/match",
		async ({ body, user, request }) => await bulkMatchFindings({ ...body, context: actorContext({ user, request }) }),
		{
			rateLimit: routeLimit("admin-curation-match", 10),
			body: CurationMatchBodySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
				200: CurationMatchResultSchema,
			},
			detail: {
				description:
					"Match up to 50 selected findings to one metadata title through the normal ingest path. Each path reports its own result code; `dryRun: true` previews the selection without importing or auditing it.",
			},
		},
	)
	.post("/curation/import", async ({ body, user, request }) => await importFinding({ ...body, context: actorContext({ user, request }) }), {
		rateLimit: routeLimit("admin-curation-import", 20),
		body: CurationImportBodySchema,
		response: {
			...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
			409: "error.response",
			200: CurationImportResultSchema,
		},
		detail: {
			description:
				"Import an unmatched file as a playable media file through the normal ingest and probe path, using an existing metadata id or creating a minimal title. The finding is kept until it is matched; an existing file at the path is refused.",
		},
	})
	.post(
		"/curation/block",
		async ({ body, user, request }) => await setBlockedPaths({ ...body, context: actorContext({ user, request }) }),
		{
			rateLimit: routeLimit("admin-curation-block", 20),
			body: CurationBlockBodySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
				200: CurationBlockResultSchema,
			},
			detail: {
				description:
					"Block up to 50 files or directories for a library so later scans never ingest them, or unblock them. A blocked path also covers its descendants; `dryRun: true` reports what would change without writing.",
			},
		},
	);
