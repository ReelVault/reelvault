import { isRecord } from "@/utils/types/type.utils";

import { withBody } from "./api-1-6-body.utils";
import { type Composed, type Dispatch, enc, jsonOf, jsonResponse, moved, NO_BYTES, type Rewrite, targetRequest } from "./api-1-6.utils";

const DRY_RUN = withBody({ dryRun: true });

function listOf(page: Record<string, unknown>): unknown[] {
	return Array.isArray(page.data) ? page.data : [];
}

/** 1.6 answered the admin overview in one `GET /admin/dashboard`; 1.7 reads each part from the resource that owns it. */
const dashboard: Composed = {
	method: "GET",
	from: "/admin/dashboard",
	run: async (request, _parts, dispatch: Dispatch) => {
		const get = (path: string): Promise<Response> =>
			dispatch(targetRequest(request, { method: "GET", path }, NO_BYTES, { parseAnswer: true }));
		const [stats, resources, providers, plugins, settings] = await Promise.all([
			get("/admin/system"),
			get("/admin/system/resources"),
			get("/admin/providers"),
			get("/admin/plugins"),
			get("/admin/settings"),
		]);
		const failed = [stats, resources, providers, plugins, settings].find((answer) => !answer.ok);
		if (failed) return failed;

		return jsonResponse({
			stats: await jsonOf(stats),
			resources: await jsonOf(resources),
			providers: listOf(await jsonOf(providers)),
			plugins: listOf(await jsonOf(plugins)),
			settings: await jsonOf(settings),
		});
	},
};

/** The 1.6 admin routes of workers, sidecars, logs, restores and plugin installs that 1.7 renamed or merged. */
export const SYSTEM_REWRITES: ReadonlyArray<Rewrite | Composed> = [
	dashboard,
	moved("GET", "/admin/diagnostics", "/admin/system/diagnostics"),
	moved("GET", "/admin/resources/export", "/admin/system/resources/export"),
	moved("GET", "/admin/logs/bundle", "/admin/log-files/bundle"),
	{
		method: "GET",
		from: "/admin/logs/download",
		to: (p) => ({ method: "GET", path: `/admin/log-files/${enc(p.query.get("fileId") ?? p.query.get("name") ?? "")}` }),
	},
	moved("GET", "/admin/database/backups/:fileName/download", "/admin/database/backups/:fileName"),
	moved("GET", "/admin/pre-major-checklist", "/admin/system/upgrade-readiness"),
	moved("GET", "/admin/downloads/auto-delete/preview", "/admin/downloads/auto-delete"),
	moved("POST", "/admin/database/restore/preview", "/admin/database/restore", { body: DRY_RUN }),
	{
		method: "DELETE",
		from: "/admin/logs/cleanup",
		to: (p) => ({
			method: "POST",
			path: "/admin/log-files/bulk-delete",
			body: { olderThanDays: Number(p.query.get("olderThanDays") ?? p.query.get("days") ?? 0) || undefined },
		}),
	},
	moved("POST", "/admin/plugins/:pluginId/uninstall", "/admin/plugins/:pluginId", { as: "DELETE" }),
	moved("POST", "/admin/plugins/install-upload", "/admin/plugins/uploads", { raw: true }),
	moved("DELETE", "/admin/sidecars/orphans", "/admin/sidecars/orphans/bulk-delete", { as: "POST" }),
	moved("POST", "/admin/sidecars/orphans/move", "/admin/sidecars/orphans/bulk-move"),
	moved("POST", "/admin/sidecars/rebuild/dry-run", "/admin/sidecars/rebuild", { body: DRY_RUN }),
	{
		method: "POST",
		from: "/admin/sidecars/save",
		to: (p) => ({
			method: "POST",
			path: "/admin/sidecars/rebuild",
			body: {
				metadataIds: isRecord(p.body) && typeof p.body.metadataId === "string" ? [p.body.metadataId] : [],
				noOverwrite: isRecord(p.body) ? p.body.noOverwrite : undefined,
				dryRun: false,
			},
		}),
	},
	moved("POST", "/admin/workers/cancel-all", "/admin/workers/bulk-cancel", { body: withBody({ all: true }) }),
	moved("GET", "/admin/workers/jobs/:id", "/admin/jobs/:id"),
	moved("POST", "/admin/workers/jobs/:id/cancel", "/admin/jobs/:id/cancel"),
	moved("GET", "/admin/workers/operations", "/admin/operations"),
	moved("GET", "/admin/workers/operations/:id/jobs", "/admin/operations/:id/jobs"),
	moved("POST", "/admin/workers/operations/cancel-all", "/admin/operations/bulk-cancel", { body: withBody({ all: true }) }),
	moved("POST", "/media-files/:mediaFileId/scan", "/media-files/:mediaFileId/verify"),
	moved("POST", "/media-files/refresh", "/media-files/bulk-refresh", { body: () => ({ all: true }) }),
	// Timeline markers are a top-level resource, not a media-files sub-path.
	moved("GET", "/media-files/markers", "/markers"),
	moved("GET", "/media-files/markers/export", "/markers/export"),
	moved("POST", "/media-files/markers/import", "/markers/import", { raw: true }),
];
