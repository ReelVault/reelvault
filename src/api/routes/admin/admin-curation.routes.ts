import { PaginatedResponseSchema, ProjectedResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { PaginationSchema, ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { bulkMatchFindings, listFindings, setBlockedPaths } from "@/services/admin/curation/curation.service";
import { adminShell } from "./admin-shell.routes";

const ReasonSchema = t.Union([
	t.Literal("recognition_failed"),
	t.Literal("type_mismatch"),
	t.Literal("no_metadata_match"),
	t.Literal("probe_failed"),
]);

const FindingSchema = t.Object(
	{
		libraryId: t.String(),
		filePath: t.String(),
		fileName: t.String(),
		reason: ReasonSchema,
		status: t.Union([t.Literal("active"), t.Literal("ignored")]),
		blocked: t.Boolean(),
	},
	{ description: "One file a scan could not ingest, with its curation state." },
);

const CurationFindingsQuerySchema = t.Composite([
	PaginationSchema,
	t.Object({
		libraryId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
		status: t.Optional(t.Union([t.Literal("active"), t.Literal("ignored"), t.Literal("all")])),
		reason: t.Optional(ReasonSchema),
		q: t.Optional(t.String({ maxLength: 200 })),
		blocked: t.Optional(t.Boolean()),
	}),
]);

const PathList = t.Array(t.String({ minLength: 1, maxLength: 1024 }), { minItems: 1, maxItems: 50 });

const MatchBodySchema = t.Object({
	libraryId: t.String({ minLength: 1, maxLength: 128 }),
	metadataId: t.String({ minLength: 1, maxLength: 128 }),
	filePaths: PathList,
	dryRun: t.Optional(t.Boolean()),
});

const BlockBodySchema = t.Object({
	libraryId: t.String({ minLength: 1, maxLength: 128 }),
	paths: PathList,
	blocked: t.Boolean(),
	dryRun: t.Optional(t.Boolean()),
});

const ItemResultSchema = t.Object({
	id: t.String(),
	ok: t.Boolean(),
	code: t.Optional(t.String()),
	mediaFileId: t.Optional(t.Union([t.String(), t.Null()])),
});

/**
 * Curator endpoints over scan findings: a server-paged report, a bounded bulk
 * match to one title, and blocked paths that future scans skip. All actions
 * return one outcome per selected path and are audited.
 */
export const adminCurationRoutes = adminShell({ tags: ["Admin"] })
	.get("/curation/findings", async ({ query }) => await listFindings(query), {
		rateLimit: routeLimit("admin-curation-findings", 120),
		query: CurationFindingsQuerySchema,
		response: { ...ROUTE_ERRORS.ADMIN, 200: PaginatedResponseSchema(ProjectedResponseSchema(FindingSchema)) },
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
			body: MatchBodySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
				200: t.Object({ metadataId: t.String(), results: t.Array(ItemResultSchema) }),
			},
			detail: {
				description:
					"Match up to 50 selected findings to one metadata title through the normal ingest path. Each path reports its own result code; `dryRun: true` previews the selection without importing or auditing it.",
			},
		},
	)
	.post(
		"/curation/block",
		async ({ body, user, request }) => await setBlockedPaths({ ...body, context: actorContext({ user, request }) }),
		{
			rateLimit: routeLimit("admin-curation-block", 20),
			body: BlockBodySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
				200: t.Object({ results: t.Array(ItemResultSchema), changedPaths: t.Array(t.String()) }),
			},
			detail: {
				description:
					"Block up to 50 files or directories for a library so later scans never ingest them, or unblock them. A blocked path also covers its descendants; `dryRun: true` reports what would change without writing.",
			},
		},
	);
