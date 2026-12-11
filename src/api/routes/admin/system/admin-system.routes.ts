import {
	AdminAuditEntrySchema,
	AdminAuditOptionsSchema,
	AdminAuditQuerySchema,
	AdminAuditSummarySchema,
	AdminCacheStatsSchema,
	AdminDashboardViewResponseSchema,
	AdminFfmpegCapabilitiesSchema,
	AdminFilesystemBrowseSchema,
	AdminResourcesResponseSchema,
	AdminStatsSchema,
	MaintenanceStatusSchema,
	MetadataProviderConfigurationSchema,
	OperationQueuedResponseSchema,
	PaginatedResponseSchema,
	PluginAdminStatusSchema,
	ProjectedResponseSchema,
	SystemSettingsGroupedSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { RefreshMetadataSchema } from "@/api/routes/admin/admin.schema";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { BinaryResponseSchema, ClampedNumeric, paginationQueryFields, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { OperationIdParams } from "@/api/schemas/common/route-params.schema";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { adminService } from "@/services/admin/admin.service";
import { adminFfmpegCapabilitiesService } from "@/services/admin/admin-diagnostics/admin-ffmpeg-capabilities.service";
import { adminResourcesService, RESOURCE_HISTORY_MAX_HOURS } from "@/services/admin/admin-diagnostics/admin-resources.service";
import { adminAuditService } from "@/services/admin/audit/admin-audit.service";
import { getMaintenanceStatus } from "@/services/admin/database/maintenance-progress.publisher";
import { browseFilesystem } from "@/services/admin/filesystem/filesystem.service";
import { getPermissions } from "@/services/auth/permissions/permission.service";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import { metadataRefreshQueueService } from "@/services/catalog/metadata/refresh/metadata-refresh-queue.service";
import { getWebhookConfig, setWebhookConfig } from "@/services/notifications/delivery/notification-webhook.service";
import { DomainError } from "@/utils/errors/domain.errors";

/** Audit filters shared by the list and the export. */
const AuditFilterFields = {
	action: t.Optional(t.Union([t.Literal("create"), t.Literal("update"), t.Literal("delete")])),
	resourceType: t.Optional(t.String({ maxLength: 100 })),
	actorUserId: t.Optional(t.String({ maxLength: 128 })),
	ipAddress: t.Optional(t.String({ maxLength: 45 })),
	requestId: t.Optional(t.String({ maxLength: 128 })),
	q: t.Optional(t.String({ maxLength: 200 })),
	from: t.Optional(t.String({ format: "date-time" })),
	to: t.Optional(t.String({ format: "date-time" })),
};

/** The audit list keeps its two legacy filters next to the SDK query contract. */
const AuditListQuerySchema = t.Composite([
	t.Object(paginationQueryFields({ maxLimit: 100 })),
	AdminAuditQuerySchema,
	t.Object({
		ipAddress: t.Optional(t.String({ maxLength: 45 })),
		requestId: t.Optional(t.String({ maxLength: 128 })),
	}),
]);

/** The resource-history window both resource routes accept. */
const ResourceHistoryHours = t.Optional(ClampedNumeric(1, RESOURCE_HISTORY_MAX_HOURS, { default: 24 }));

/** Set on a stats response served from the stale snapshot while it revalidates. */
const STATS_STALE_HEADER = "X-Admin-Stats-Stale";

/** Preview counts and, for a dry run, the cache paths that would be unlinked (capped in the service). */
const ImageCachePurgePreviewSchema = t.Object({
	dryRun: t.Boolean(),
	files: t.Integer({ minimum: 0 }),
	bytes: t.Integer({ minimum: 0 }),
	paths: t.Optional(t.Array(t.String())),
});

export const adminSystemRoutes = adminShell()
	.model({
		"admin.refreshMetadata": RefreshMetadataSchema,
		"admin.stats": AdminStatsSchema,
		"admin.dashboardView": AdminDashboardViewResponseSchema,
		"admin.audit": PaginatedResponseSchema(ProjectedResponseSchema(AdminAuditEntrySchema)),
		"admin.filesystemBrowse": AdminFilesystemBrowseSchema,
	})
	.get(
		"/maintenance/status/:operationId",
		({ params }) => {
			const status = getMaintenanceStatus(params.operationId);
			if (!status) {
				throw new DomainError("not_found", "Maintenance operation not found", { code: "maintenance.status_not_found" });
			}

			return status;
		},
		{
			params: OperationIdParams,
			response: { ...ROUTE_ERRORS.ADMIN, 200: MaintenanceStatusSchema },
			detail: { description: "Poll fallback for the latest stage of a maintenance operation." },
		},
	)
	.get("/directories", async ({ query }) => await browseFilesystem(query.path), {
		query: t.Object({
			path: t.Optional(t.String()),
		}),
		rateLimit: routeLimit("admin-filesystem-browse", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.filesystemBrowse" },
		detail: {
			description: "Browse directories on the server filesystem for library configuration.",
		},
	})
	.get(
		"/system",
		async ({ set }) => {
			const { value, stale } = await adminService.statsWithFreshness();
			if (stale) set.headers[STATS_STALE_HEADER] = "1";

			return value;
		},
		{
			response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.stats" },
			detail: {
				description: "Retrieve runtime server information: memory usage, uptime, active streaming sessions, and queue health.",
			},
		},
	)
	.get("/system/caches", async () => await adminService.cacheStats(), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: AdminCacheStatsSchema },
		detail: {
			description:
				"Retrieve server cache statistics: disk usage of transcode, image, and subtitle caches plus in-memory cache entry counts and hit rates.",
		},
	})
	.delete(
		"/system/caches/images",
		async ({ query, actor }) => await adminService.purgeImageCache({ dryRun: query.dryRun ?? true }, actor),
		{
			rateLimit: routeLimit("admin-image-cache-purge", 10),
			query: t.Object({ dryRun: t.Optional(t.Boolean()) }),
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: ImageCachePurgePreviewSchema },
			detail: {
				description:
					"Preview or delete the optimized image copies. Originals are kept; a deleted copy is rebuilt on its next request. Defaults to a dry run that removes nothing; pass dryRun: false to actually delete. The preview lists up to 100 cache paths.",
			},
		},
	)
	.get("/dashboard", async () => await adminService.dashboard(), {
		response: {
			200: t.Object({
				stats: AdminStatsSchema,
				resources: t.Object({
					monitoringEnabled: t.Boolean(),
					memoryThresholdPercent: t.Number(),
					diskThresholdPercent: t.Number(),
					enableDynamicThrottling: t.Boolean(),
				}),
				providers: t.Array(MetadataProviderConfigurationSchema),
				plugins: t.Array(PluginAdminStatusSchema),
				settings: SystemSettingsGroupedSchema,
			}),
			...ROUTE_ERRORS.ADMIN,
		},
		...cached({ maxAge: 10, private: true }),
		detail: {
			description: "Aggregate dashboard: stats, resource config, providers, plugins, and settings in one call.",
		},
	})
	.get("/dashboard-view", async ({ user }) => await adminService.dashboardView(getPermissions(user)), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.dashboardView" },
		...cached({ maxAge: 4, private: true }),
		detail: {
			description:
				"Admin dashboard composite: stats, libraries, recent worker operations, audit feed, error logs and update status in one call.",
		},
	})
	.get("/system/resources", async ({ query }) => await adminResourcesService.getResourcesView(query.hours), {
		query: t.Object({ hours: ResourceHistoryHours }),
		response: { ...ROUTE_ERRORS.ADMIN, 200: AdminResourcesResponseSchema },
		// The monitoring page polls this continuously; a 2s body cache collapses
		// bursts (compression memoized) without hiding live movement.
		...cached({ maxAge: 2, private: true }),
		detail: {
			description: "Retrieve system resource metrics: CPU, memory, disk usage, alerts, and historical data for the last 24 hours.",
		},
	})
	.get(
		"/system/resources/export",
		async ({ query }) => {
			const exported = await adminResourcesService.exportHistory(query.hours, query.format);

			return attachmentResponse(exported.body, { filename: exported.filename, contentType: exported.contentType });
		},
		{
			rateLimit: routeLimit("admin-resources-export", 10),
			query: t.Object({
				hours: ResourceHistoryHours,
				format: t.Optional(t.Union([t.Literal("csv"), t.Literal("json")])),
			}),
			// Binary-style attachment: the handler returns a Response, not JSON.
			response: { ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				description: "Download every resource sample of the history window as CSV or JSON.",
			},
		},
	)
	.get("/system/ffmpeg", () => adminFfmpegCapabilitiesService.getCapabilities(), {
		rateLimit: routeLimit("admin-ffmpeg-capabilities", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: AdminFfmpegCapabilitiesSchema },
		detail: {
			description:
				"Report what FFmpeg supports and which hardware accelerator the server actually uses: version, binary path, configured vs effective hwaccel, test-encode verification (with the failure reason), hardware APIs and encoders, and the detected DRM device.",
		},
	})
	.post("/system/ffmpeg/refresh", async () => await adminFfmpegCapabilitiesService.refreshCapabilities(), {
		rateLimit: routeLimit("admin-ffmpeg-capabilities-refresh", 5),
		response: { ...ROUTE_ERRORS.ADMIN, 200: AdminFfmpegCapabilitiesSchema },
		detail: {
			description:
				"Re-run FFmpeg capability detection (encoder/hwaccel probes plus the test encode) and additionally run a one-off hardware decode test on the effective accelerator.",
		},
	})
	.get("/audit", async ({ query }) => await adminAuditService.getAll(query), {
		query: AuditListQuerySchema,
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.audit" },
		...cached({ maxAge: 10, private: true }),
		detail: { description: "Retrieve administrator audit events with pagination and resource filters." },
	})
	.get("/audit/facets", async () => await adminAuditService.getFilterOptions(), {
		response: { ...ROUTE_ERRORS.ADMIN, 200: AdminAuditOptionsSchema },
		detail: { description: "Resource types and administrators in the audit log, for the audit filter dropdowns." },
	})
	.get("/audit/summary", async ({ query }) => await adminAuditService.getSummary(query), {
		rateLimit: routeLimit("admin-audit-summary", 60),
		query: t.Object({ ...AuditFilterFields, limit: t.Optional(ClampedNumeric(1, 50)) }),
		response: { ...ROUTE_ERRORS.ADMIN, 200: AdminAuditSummarySchema },
		detail: { description: "Activity per administrator for the audit filters: totals per action and the latest entry." },
	})
	.get(
		"/audit/export",
		async ({ query }) => {
			const exported = await adminAuditService.exportEntries(query);

			return attachmentResponse(exported.body, { filename: exported.filename, contentType: exported.contentType });
		},
		{
			rateLimit: routeLimit("admin-audit-export", 10),
			query: t.Object({
				...AuditFilterFields,
				format: t.Optional(t.Union([t.Literal("csv"), t.Literal("jsonl")])),
			}),
			// Attachment download: the handler returns a Response, not JSON.
			response: { ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				description: "Download the audit entries matching the filters as CSV or JSON Lines, up to 10 000 entries.",
			},
		},
	)
	.delete(
		"/metadata/orphans",
		async ({ status, actor }) => {
			const queued = await metadataService.deleteOrphans(actor);

			return status(202, { success: true, operationId: queued.operationId, status: "pending" });
		},
		{
			rateLimit: routeLimit("admin-metadata-orphans-delete", 10),
			response: {
				...ROUTE_ERRORS.ADMIN,
				202: OperationQueuedResponseSchema,
			},
			detail: {
				description: "Queue a sweep that removes orphan metadata records without linked media files.",
			},
		},
	)
	.post(
		"/refresh-metadata",
		async ({ body, status, actor }) => {
			const task = await metadataRefreshQueueService.queue(body, actor);
			if (!task)
				throw new DomainError("internal", "Metadata refresh operation was not created", { code: "admin.metadata.refresh_not_created" });

			return status(202, {
				success: true,
				operationId: task.operationId,
				status: "pending",
			});
		},
		{
			rateLimit: routeLimit("admin-metadata-refresh", 5),
			body: "admin.refreshMetadata",
			response: { ...ROUTE_ERRORS.ADMIN, 202: OperationQueuedResponseSchema },
			detail: {
				description: "Manually trigger a metadata refresh task for one metadata entry.",
			},
		},
	)
	.get("/notification-webhook", () => getWebhookConfig(), {
		response: {
			...ROUTE_ERRORS.ADMIN,
			200: t.Object({ url: t.String(), types: t.Array(t.String()), hasSecret: t.Boolean() }),
		},
		detail: { description: "Read the core notification webhook routing; the signing secret is never returned." },
	})
	.patch("/notification-webhook", async ({ body, actor }) => await setWebhookConfig(body, actor), {
		rateLimit: routeLimit("admin-notification-webhook-update", 10),
		body: t.Object({
			url: t.String({ maxLength: 2048 }),
			types: t.Array(t.String({ maxLength: 100 }), { maxItems: 64 }),
			secret: t.Optional(t.String({ maxLength: 4096 })),
		}),
		response: {
			...ROUTE_ERRORS.ADMIN,
			200: t.Object({ url: t.String(), types: t.Array(t.String()), hasSecret: t.Boolean() }),
		},
		detail: { description: "Configure the signed HTTPS webhook and which notification types it receives." },
	});
