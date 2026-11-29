import { PaginatedResponseSchema, ProjectedResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { BinaryResponseSchema, listQuerySchema, ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { orphanSidecarsService } from "@/services/admin/orphan-sidecars/orphan-sidecars.service";
import { sidecarRebuildService } from "@/services/admin/sidecar-rebuild/sidecar-rebuild.service";
import { adminShell } from "./admin-shell.routes";

const SidecarTypeSchema = t.Union([t.Literal("nfo"), t.Literal("subtitle"), t.Literal("artwork")]);
const SidecarActionSchema = t.Union([t.Literal("delete"), t.Literal("move"), t.Literal("export")]);

const OrphanSidecarSchema = t.Object(
	{
		/** Path relative to the library root, with `/` separators. */
		path: t.String(),
		type: SidecarTypeSchema,
		size: t.Integer({ minimum: 0 }),
		modifiedAt: t.String({ format: "date-time" }),
		library: t.Object({ id: t.String(), name: t.String() }),
		actions: t.Array(SidecarActionSchema),
	},
	{ description: "One ReelVault-managed sidecar with no owning media file." },
);

/** Shared query envelope for the list and the export: paging, projection, filters and sorting. */
const OrphanSidecarsQuerySchema = listQuerySchema({
	filters: t.Object({
		libraryId: t.Optional(t.String({ maxLength: 128 })),
		type: t.Optional(SidecarTypeSchema),
		q: t.Optional(t.String({ maxLength: 200 })),
	}),
	sorting: t.Object({
		sortBy: t.Optional(t.Union([t.Literal("path"), t.Literal("type"), t.Literal("size"), t.Literal("modifiedAt"), t.Literal("library")])),
		sortOrder: t.Optional(t.Union([t.Literal("asc"), t.Literal("desc")])),
	}),
});

const OrphanPathsSchema = t.Object({
	libraryId: t.String({ minLength: 1, maxLength: 128 }),
	paths: t.Array(t.String({ minLength: 1, maxLength: 512 }), { minItems: 1, maxItems: 200 }),
});

const DeleteOrphansBodySchema = t.Composite([
	OrphanPathsSchema,
	t.Object({
		/** Deletes are refused until the caller explicitly confirms the paths from the report. */
		confirm: t.Optional(t.Boolean()),
	}),
]);

const MoveOrphansBodySchema = t.Composite([OrphanPathsSchema, t.Object({ targetFolder: t.String({ minLength: 1, maxLength: 1024 }) })]);

/** A rebuild is scoped to one library or to at most 200 explicit titles; the service rejects both or neither. */
const RebuildBodySchema = t.Object({
	libraryId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
	metadataIds: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 200 })),
	noOverwrite: t.Optional(t.Boolean()),
});

const RebuildSummarySchema = t.Object({
	titles: t.Integer({ minimum: 0 }),
	written: t.Integer({ minimum: 0 }),
	skipped: t.Integer({ minimum: 0 }),
	failed: t.Integer({ minimum: 0 }),
	missingMediaPathCount: t.Integer({ minimum: 0 }),
	missingMediaPaths: t.Array(t.String(), { maxItems: 20 }),
});

/**
 * Admin routes for the bounded orphan NFO/sidecar report. Detection scans only
 * active library paths, keeps one cacheable result and ignores unrelated user
 * files; every mutation rechecks the reported paths before touching disk and
 * writes an audit entry. All routes inherit the `adminOnly` shell guard — no
 * new permission is introduced.
 */
export const adminSidecarsRoutes = adminShell({ tags: ["Admin"] })
	.get("/sidecars/orphans", async ({ query }) => await orphanSidecarsService.list(query), {
		rateLimit: routeLimit("admin-sidecars-list", 120),
		query: OrphanSidecarsQuerySchema,
		response: { ...ROUTE_ERRORS.ADMIN, 200: PaginatedResponseSchema(ProjectedResponseSchema(OrphanSidecarSchema)) },
		detail: {
			description:
				"List cached orphan NFO, subtitle and artwork sidecars in library folders as a paginated, filterable and sortable page. Each entry carries its path relative to the library root, type, size, modification time, library and available actions.",
		},
	})
	.get(
		"/sidecars/orphans/export",
		async ({ query, user, request }) => {
			const exported = await orphanSidecarsService.exportReport(query, actorContext({ user, request }));

			return attachmentResponse(exported.body, { filename: exported.filename, contentType: exported.contentType });
		},
		{
			rateLimit: routeLimit("admin-sidecars-export", 10),
			query: t.Composite([OrphanSidecarsQuerySchema, t.Object({ format: t.Optional(t.Literal("json")) })]),
			response: { ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				description:
					"Download every orphan sidecar matching the list filters as a JSON attachment with a generation timestamp and item count.",
			},
		},
	)
	.delete(
		"/sidecars/orphans",
		async ({ body, user, request }) => await orphanSidecarsService.deleteOrphans(body, actorContext({ user, request })),
		{
			rateLimit: routeLimit("admin-sidecars-delete", 20),
			body: DeleteOrphansBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: t.Object({ deletedCount: t.Integer({ minimum: 0 }) }) },
			detail: {
				description:
					"Delete one or many reported orphan sidecars. The relative paths must still appear in the current report and `confirm: true` is required; the deletion is audited.",
			},
		},
	)
	.post(
		"/sidecars/orphans/move",
		async ({ body, user, request }) => await orphanSidecarsService.moveOrphans(body, actorContext({ user, request })),
		{
			rateLimit: routeLimit("admin-sidecars-move", 20),
			body: MoveOrphansBodySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN,
				409: "error.response",
				200: t.Object({ movedCount: t.Integer({ minimum: 0 }), targetFolder: t.String() }),
			},
			detail: {
				description:
					"Move reported orphan sidecars into a folder inside an active library path, refusing traversal and existing destinations. The move is audited.",
			},
		},
	)
	.post("/sidecars/rebuild/dry-run", async ({ body }) => await sidecarRebuildService.dryRun(body), {
		rateLimit: routeLimit("admin-sidecars-rebuild-dry-run", 20),
		body: RebuildBodySchema,
		response: {
			...ROUTE_ERRORS.VALIDATED_ADMIN,
			200: t.Object({
				titleCount: t.Integer({ minimum: 0 }),
				sidecarCount: t.Integer({ minimum: 0 }),
				existingCount: t.Integer({ minimum: 0 }),
				missingMediaPathCount: t.Integer({ minimum: 0 }),
				missingMediaPaths: t.Array(t.String(), { maxItems: 20 }),
			}),
		},
		detail: {
			description:
				"Count the managed NFO documents a rebuild would plan for a library or selected titles without writing to disk. Missing media paths are reported, not treated as an error.",
		},
	})
	.post(
		"/sidecars/rebuild",
		async ({ body, user, request }) => await sidecarRebuildService.rebuild(body, actorContext({ user, request })),
		{
			rateLimit: routeLimit("admin-sidecars-rebuild", 10),
			body: RebuildBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: RebuildSummarySchema },
			detail: {
				description:
					"Regenerate managed NFO documents from the database for a library or selected titles. Existing files are backed up as `.bak` unless `noOverwrite` is set; each run returns written, skipped and failed counts, and is audited.",
			},
		},
	)
	.post("/sidecars/save", async ({ body, user, request }) => await sidecarRebuildService.saveTitle(body, actorContext({ user, request })), {
		rateLimit: routeLimit("admin-sidecars-save", 30),
		body: t.Object({ metadataId: t.String({ minLength: 1, maxLength: 128 }), noOverwrite: t.Optional(t.Boolean()) }),
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: RebuildSummarySchema },
		detail: {
			description:
				"Write the managed NFO documents of one title on demand from the database, using the same overwrite and `.bak` rules as a rebuild. The save is audited.",
		},
	});
