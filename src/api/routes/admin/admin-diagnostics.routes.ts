import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { BinaryResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { getDiagnosticsBundle } from "@/services/admin/admin-diagnostics/diagnostics.service";
import { adminShell } from "./admin-shell.routes";

export const adminDiagnosticsRoutes = adminShell({ tags: ["Admin"] }).get(
	"/diagnostics",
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
			description:
				"Download a redacted support bundle as a zip archive: server version and build, sanitized environment, hardware and resource snapshot, FFmpeg capabilities, active stream and job counts, a bounded log tail and the latest errors. The database and media files are never included.",
		},
	},
);
