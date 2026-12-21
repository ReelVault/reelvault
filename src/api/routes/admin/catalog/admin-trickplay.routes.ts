import {
	type BulkStatus,
	DerivativesSummarySchema,
	PluginArtifactStatsSchema,
	TrickplayDeleteResultSchema,
	TrickplayOrphanDeleteRequestSchema,
	TrickplayOrphanDeleteResultSchema,
	TrickplayRegenerateRequestSchema,
	TrickplayRegenerationQueuedSchema,
	TrickplayRegenerationReportSchema,
	TrickplayStatsSchema,
	type TrickplayStorageMigrationItem,
	TrickplayStorageMigrationRequestSchema,
	type TrickplayStorageMigrationResult,
	TrickplayStorageMigrationResultSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { OperationIdParams } from "@/api/schemas/common/route-params.schema";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { trickplayAdminService } from "@/services/trickplay/trickplay-admin.service";
import {
	deleteOrphanTrickplayDirectories,
	migrateTrickplayStorage,
	reportTrickplayStorage,
	type TrickplayStorageItemResult,
} from "@/services/trickplay/trickplay-storage-migration.service";
import { unique } from "@/utils/array/array.utils";
import { cataloguedErrorCode, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

const trickplayAuditLogger = createLogger("AdminTrickplayRoutes");
const derivativesAuditLogger = createLogger("AdminDerivativesRoutes");
/** Most files one regeneration request queues; the rest are reported as remaining for a later request. */
const REGENERATE_MAX_FILES = 2000;

/** One migration outcome in the bulk-result item shape the route answers. */
function toMigrationItem(item: TrickplayStorageItemResult): TrickplayStorageMigrationItem {
	let status: BulkStatus;
	switch (item.status) {
		case "moved": {
			status = "ok";
			break;
		}
		case "dry-run": {
			status = "wouldApply";
			break;
		}
		case "failed": {
			status = "error";
			break;
		}
		case "skipped": {
			status = "skipped";
			break;
		}
	}
	const result: TrickplayStorageMigrationItem = { id: item.mediaFileId, status };

	if (item.code) result.code = cataloguedErrorCode(item.code, "trickplay.migration_failed") ?? "trickplay.migration_failed";
	if (item.from) result.from = item.from;
	if (item.to) result.to = item.to;
	if (item.reason) result.reason = item.reason;

	return result;
}

export const adminTrickplayRoutes = adminShell()
	.get("/trickplay", async () => await trickplayAdminService.stats(), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: TrickplayStatsSchema },
		detail: {
			operationId: "getAdminTrickplay",
			summary: "Counts of media files with and without built-in trickplay previews, plus core artifact storage usage",
			description: "Counts of media files with and without built-in trickplay previews, plus core artifact storage usage.",
		},
	})
	.get("/trickplay/artifacts", async () => ({ artifacts: await mediaArtifactsService.countByOwnerAndKind() }), {
		response: {
			...ROUTE_ERRORS.ADMIN,
			200: PluginArtifactStatsSchema,
		},
		detail: {
			operationId: "listAdminTrickplayArtifacts",
			summary: "Artifact rows per owner (core or plugin) and kind, for the storage overview",
			description: "Artifact rows per owner (core or plugin) and kind, for the storage overview.",
		},
	})
	.post(
		"/trickplay/bulk-delete",
		async ({ body, actor }) => {
			const dryRun = body.dryRun === true;
			const result = await trickplayAdminService.deletePreviews(body.ids, { dryRun });
			// A dry run removes nothing, so there is no change to put on record.
			if (!dryRun) {
				recordAuditSafe(
					{
						action: "delete",
						resourceType: "trickplay",
						summary: `${result.artifacts} trickplay artifact(s) removed from ${result.mediaFiles} media file(s)`,
						after: { ids: body.ids },
						context: actor,
					},
					trickplayAuditLogger,
				);
			}

			return { ...result, dryRun };
		},
		{
			rateLimit: routeLimit("admin-trickplay-delete-bulk", 10),
			body: t.Object({
				ids: t.Array(t.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 500 }),
				dryRun: t.Optional(t.Boolean()),
			}),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: TrickplayDeleteResultSchema },
			detail: {
				operationId: "bulkDeleteAdminTrickplay",
				summary: "Remove the core trickplay previews of up to 500 media files at once",
				description: "Remove the core trickplay previews of up to 500 media files at once.",
			},
		},
	)
	.post(
		"/trickplay/bulk-generate",
		async ({ status }) => {
			const mediaFileIds = await trickplayAdminService.findMediaFileIdsMissingTrickplay();
			// One batched enqueue (shared operation, chunked inserts) instead of a
			// per-file operation/transaction — thousands of files land in one pass.
			const { operationId, enqueued } = await trickplayAdminService.enqueueGenerationMany(mediaFileIds);

			return status(202, { enqueued, ...(operationId ? { operationId } : {}) });
		},
		{
			rateLimit: routeLimit("admin-trickplay-generate-all", 5),
			response: {
				...ROUTE_ERRORS.ADMIN,
				202: t.Object({ enqueued: t.Number(), operationId: t.Optional(t.String()) }),
			},
			detail: {
				operationId: "bulkGenerateAdminTrickplay",
				summary: "Enqueue trickplay generation for every media file that is missing it",
				description: "Enqueue trickplay generation for every media file that is missing it.",
			},
		},
	)
	.post(
		"/trickplay/bulk-regenerate",
		async ({ body, status }) => {
			const scopes =
				body.scope === "titles" ? unique(body.ids).map((id) => ({ kind: "title" as const, id })) : [{ kind: body.scope, id: body.id }];
			const force = body.force ?? false;
			const [queued, matching] = await Promise.all([
				trickplayAdminService.findMediaFileIdsForRegenerations(scopes, force, REGENERATE_MAX_FILES),
				trickplayAdminService.countForRegenerations(scopes, force),
			]);
			const { operationId, enqueued } = await trickplayAdminService.enqueueGenerationMany(queued);

			return status(202, {
				...(operationId ? { operationId } : {}),
				matching,
				enqueued,
				remaining: Math.max(0, matching - queued.length),
			});
		},
		{
			rateLimit: routeLimit("admin-trickplay-regenerate", 5),
			body: TrickplayRegenerateRequestSchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 202: TrickplayRegenerationQueuedSchema },
			detail: {
				operationId: "bulkRegenerateAdminTrickplay",
				summary: "Enqueue trickplay generation for one library, title or season",
				description:
					"Enqueue trickplay generation for one library, title or season. Without force only files with no previews are queued; with force existing previews are regenerated too.",
			},
		},
	)
	.get(
		"/operations/:operationId/report",
		async ({ params }) => {
			if (!(await trickplayAdminService.isGenerationOperation(params.operationId))) {
				throw new DomainError("not_found", "Trickplay operation was not found", {
					code: "trickplay.operation_not_found",
					params: { operationId: params.operationId },
				});
			}

			return await trickplayAdminService.regenerationReport(params.operationId);
		},
		{
			params: OperationIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: TrickplayRegenerationReportSchema },
			detail: {
				operationId: "getAdminOperationReport",
				summary: "Outcome counts of a trickplay operation, including the jobs the storage budget skipped",
				description: "Outcome counts of a trickplay operation, including the jobs the storage budget skipped.",
			},
		},
	)
	.get("/derivatives", async () => ({ trickplay: await reportTrickplayStorage() }), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: DerivativesSummarySchema },
		detail: {
			operationId: "listAdminDerivatives",
			summary: "Where generated previews are stored and which old directories are unreachable",
			description: "Where generated previews are stored and which old directories are unreachable.",
		},
	})
	.post(
		"/derivatives/trickplay/bulk-migrate",
		async ({ body, actor }) => {
			const migrated = await migrateTrickplayStorage(body);
			const results = migrated.items.map(toMigrationItem);
			const result: TrickplayStorageMigrationResult = {
				dryRun: migrated.dryRun,
				summary: {
					ok: results.filter((entry) => entry.status === "ok").length,
					failed: results.filter((entry) => entry.status === "error").length,
					skipped: results.filter((entry) => entry.status === "skipped").length,
				},
				results,
				to: migrated.to,
			};
			if (!body.dryRun) {
				recordAuditSafe(
					{
						action: "update",
						resourceType: "trickplay",
						resourceId: "storage",
						summary: `${result.summary.ok} generation(s) moved to ${result.to}`,
						after: { to: result.to, libraryId: body.libraryId },
						context: actor,
					},
					derivativesAuditLogger,
				);
			}

			return result;
		},
		{
			rateLimit: routeLimit("admin-derivatives-trickplay-migrate", 5),
			body: TrickplayStorageMigrationRequestSchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: TrickplayStorageMigrationResultSchema },
			detail: {
				operationId: "bulkMigrateAdminDerivativesTrickplay",
				summary: "Move trickplay generations between central and sidecar storage; dry run changes nothing",
				description: "Move trickplay generations between central and sidecar storage; dry run changes nothing.",
			},
		},
	)
	.post(
		"/derivatives/trickplay/orphans/bulk-delete",
		async ({ body, actor }) => {
			const result = await deleteOrphanTrickplayDirectories({
				dryRun: body.dryRun,
				// Deleting needs an explicit, previously reviewed path list and no dry-run flag.
				confirm: body.dryRun !== true && body.paths !== undefined,
				onlyPaths: body.paths,
			});
			if (!result.dryRun) {
				recordAuditSafe(
					{
						action: "delete",
						resourceType: "trickplay",
						resourceId: "orphans",
						summary: `${result.deleted} orphan directory(ies) removed`,
						context: actor,
					},
					derivativesAuditLogger,
				);
			}

			return result;
		},
		{
			rateLimit: routeLimit("admin-derivatives-trickplay-orphans", 5),
			body: TrickplayOrphanDeleteRequestSchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: TrickplayOrphanDeleteResultSchema },
			detail: {
				operationId: "bulkDeleteAdminDerivativesTrickplayOrphans",
				summary: "Delete unreferenced trickplay directories",
				description: "Preview or delete unreferenced trickplay directories; deletion needs the reviewed paths and no dry-run flag.",
			},
		},
	);
