import {
	AdminAnalyticsSchema,
	AdminProcessesResponseSchema,
	PreMajorChecklistSchema,
	RemoteAccessDiagnosticsSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { BinaryResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { remoteAccessService } from "@/services/admin/access/remote-access.service";
import { adminProcessesService } from "@/services/admin/admin-diagnostics/admin-processes.service";
import { getDiagnosticsBundle } from "@/services/admin/admin-diagnostics/diagnostics.service";
import { adminAnalyticsService } from "@/services/admin/dashboard/admin-analytics.service";
import { preMajorChecklistService } from "@/services/admin/release/pre-major-checklist.service";

/**
 * Read-only views of the running server: usage analytics, the live process
 * list, remote-access checks, the pre-major readiness checklist and the
 * support bundle. They share one shell and one file because none of them
 * mutates state or owns a resource.
 */
export const adminStatusRoutes = adminShell()
	.model({
		"admin.processes": AdminProcessesResponseSchema,
	})
	.get("/analytics", async ({ query }) => await adminAnalyticsService.getAnalytics(query.days), {
		rateLimit: routeLimit("admin-analytics", 60),
		query: t.Object({
			days: t.Optional(t.Numeric({ minimum: 1, maximum: 365 })),
		}),
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: AdminAnalyticsSchema },
		detail: {
			operationId: "getAdminAnalytics",
			summary: "Retrieve comprehensive server-wide streaming and watch statistics for administrators",
			description: "Retrieve comprehensive server-wide streaming and watch statistics for administrators.",
		},
	})
	.get("/system/remote-access", async () => await remoteAccessService.getDiagnostics(), {
		rateLimit: routeLimit("admin-network-remote-access", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: RemoteAccessDiagnosticsSchema },
		detail: {
			operationId: "listAdminSystemRemoteAccess",
			summary: "Remote-access configuration checks and generated reverse-proxy snippets",
			description: "Remote-access configuration checks and generated reverse-proxy snippets.",
		},
	})
	.get("/system/processes", () => adminProcessesService.getProcesses(), {
		rateLimit: routeLimit("admin-processes-list", 120),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.processes" },
		detail: {
			operationId: "listAdminSystemProcesses",
			summary: "Snapshot of every live child process (ffmpeg streaming/background, ffprobe, diagnostics)",
			description: "Snapshot of every live child process (ffmpeg streaming/background, ffprobe, diagnostics).",
		},
	})
	.get("/system/upgrade-readiness", async () => await preMajorChecklistService.getChecklist(), {
		rateLimit: routeLimit("admin-pre-major-checklist", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: PreMajorChecklistSchema },
		detail: {
			operationId: "listAdminSystemUpgradeReadiness",
			summary: "Read the upgrade readiness checklist",
			description:
				"Read-only pre-major readiness checklist: verified backup age, active stream count, pending migrations, watched-history and catalog counts, and disk usage, with an overall ready flag and stable blocking reason codes.",
		},
	})
	.get(
		"/system/diagnostics",
		async ({ request }) => {
			const bundle = await getDiagnosticsBundle(request.signal);
			const { bundleVersion, counts, generatedAt } = bundle.manifest;

			return attachmentResponse(bundle.data, {
				filename: bundle.filename,
				contentType: "application/zip",
				headers: {
					"X-Diagnostics-Version": String(bundleVersion),
					"X-Diagnostics-Entries": String(counts.entries),
					"X-Diagnostics-Log-Lines": String(counts.logLines),
					"X-Diagnostics-Errors": String(counts.errorEntries),
					"X-Diagnostics-Bytes": String(bundle.data.byteLength),
					"X-Diagnostics-Generated-At": generatedAt,
				},
			});
		},
		{
			rateLimit: routeLimit("admin-diagnostics", 3),
			response: { ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				operationId: "getAdminSystemDiagnostics",
				summary: "Download a redacted support bundle",
				description:
					"Download a redacted support bundle as a zip archive: server version and build, sanitized environment, hardware and resource snapshot, FFmpeg capabilities, active stream and job counts, a bounded log tail and the latest errors. The database and media files are never included.",
			},
		},
	);
