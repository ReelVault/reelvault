import { peekAllowsAdminAccess } from "@/api/middleware/auth/auth.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import {
	type MetadataRefreshQueueInput,
	metadataRefreshQueueService,
} from "@/services/catalog/metadata/refresh/metadata-refresh-queue.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

import { withBody } from "./api-1-6-body.utils";
import { composeDashboardView } from "./api-1-6-dashboard.utils";
import {
	bodyField,
	type Composed,
	type Dispatch,
	enc,
	jsonOf,
	jsonResponse,
	moved,
	NO_BYTES,
	type RequestParts,
	type Rewrite,
	successReply,
	targetRequest,
} from "./api-1-6.utils";

const DRY_RUN = withBody({ dryRun: true });

/** 1.6 answered `{ user, profiles }`; 1.7 answers the user row with its `profiles` fragment beside it. */
async function userFullReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const { profiles, ...user } = await jsonOf(response);

	return jsonResponse({ user, profiles: Array.isArray(profiles) ? profiles : [] });
}

/** 1.6 queued a title, batch or full-catalog refresh at `/admin/refresh-metadata`; 1.7 queues one title at its own route. */
async function refreshMetadataLegacy(request: Request, parts: RequestParts, dispatch: Dispatch): Promise<Response> {
	// Same fail-closed peek as the title refreshes: only a verdict passing the shell's checks exactly skips the dispatch.
	if (!(await peekAllowsAdminAccess(request))) {
		const guard = await dispatch(targetRequest(request, { method: "GET", path: "/admin/system" }, NO_BYTES, { parseAnswer: true }));
		if (!guard.ok) return guard;
	}

	const input: MetadataRefreshQueueInput = {};
	const metadataId = bodyField(parts.body, "metadataId");
	if (typeof metadataId === "string") input.metadataId = metadataId;
	const metadataIds = bodyField(parts.body, "metadataIds");
	if (Array.isArray(metadataIds)) input.metadataIds = metadataIds.filter((id): id is string => typeof id === "string");
	const task = await metadataRefreshQueueService.queue(input, { headers: request.headers });
	if (!task)
		throw new DomainError("internal", "Metadata refresh operation was not created", { code: "admin.metadata.refresh_not_created" });

	return jsonResponse({ success: true, operationId: task.operationId, status: "pending" }, 202);
}

/** 1.6 reported each bulk plugin toggle as `{ pluginId, ok, error?, errorCode? }`; 1.7 answers the bulk envelope with `status` per id. */
async function pluginsBulkReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const bulk = await jsonOf(response);
	const rows = Array.isArray(bulk.results) ? bulk.results : [];
	const results: unknown[] = [];

	for (const row of rows) {
		if (!isRecord(row)) continue;
		results.push({
			pluginId: row.id,
			ok: row.status === "ok",
			...(typeof row.error === "string" ? { error: row.error } : {}),
			...(typeof row.code === "string" ? { errorCode: row.code } : {}),
		});
	}

	return jsonResponse({ results });
}

/** 1.6 reported each revoked user as `revoked`/`would_revoke`/`skipped`; 1.7 answers the bulk envelope with `ok`/`wouldApply`/`error`/`skipped`. */
async function revokeSessionsReply(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const bulk = await jsonOf(response);
	const rows = Array.isArray(bulk.results) ? bulk.results : [];
	const dryRun = bulk.dryRun === true;
	const results: unknown[] = [];

	for (const row of rows) {
		if (!isRecord(row)) continue;
		let status = "skipped";
		if (row.status === "ok") status = dryRun ? "would_revoke" : "revoked";
		else if (row.status === "wouldApply") status = "would_revoke";
		results.push({
			id: row.id,
			status,
			...(typeof row.code === "string" ? { errorCode: row.code } : {}),
		});
	}

	return jsonResponse({ matched: bulk.matched, affected: bulk.affected, results });
}

/** The 1.6 admin routes of accounts, jobs, system diagnostics, settings, updates and storage. */
export const ADMIN_REWRITES: ReadonlyArray<Rewrite | Composed> = [
	// Accounts and access.
	moved("GET", "/admin/users/:userId/full", "/admin/users/:userId", { query: () => ({ include: "profiles" }), reply: userFullReply }),
	moved("GET", "/admin/users/:userId/sessions", "/admin/sessions", {
		query: (p) => ({ ...Object.fromEntries(p.query), userId: p.params.userId ?? "" }),
	}),
	moved("DELETE", "/admin/users/:userId/sessions/:sessionId", "/admin/sessions/:sessionId", { reply: successReply }),
	moved("POST", "/admin/users/sessions/revoke", "/admin/sessions/bulk-revoke", {
		body: (p) => ({
			ids: bodyField(p.body, "userIds"),
			role: bodyField(p.body, "role"),
			banned: bodyField(p.body, "banned"),
			inactiveDays: bodyField(p.body, "inactiveDays"),
			excludeSelf: bodyField(p.body, "excludeSelf"),
			dryRun: bodyField(p.body, "dryRun"),
		}),
		reply: revokeSessionsReply,
	}),
	// 1.6 answered `{ success: true }`; 1.7's PUT answers 204.
	moved("POST", "/admin/users/:userId/password", "/admin/users/:userId/password", { as: "PUT", reply: successReply }),
	moved("POST", "/admin/users/:userId/profiles/progress-transfer/preview", "/admin/users/:userId/profiles/progress-transfer", {
		body: DRY_RUN,
	}),
	moved("GET", "/admin/audit/options", "/admin/audit/facets"),
	// Workers, jobs and operations.
	moved("PUT", "/admin/workers/:workerId/enabled", "/admin/workers/:workerId", { as: "PATCH" }),
	moved("PUT", "/admin/workers/:workerId/triggers", "/admin/workers/:workerId", { as: "PATCH" }),
	moved("POST", "/admin/workers/categories/:category/run", "/admin/workers/bulk-run", { body: (p) => ({ category: p.params.category }) }),
	moved("GET", "/admin/workers/jobs", "/admin/jobs"),
	moved("POST", "/admin/workers/jobs/:id/retry", "/admin/jobs/:id/retry"),
	moved("GET", "/admin/workers/operations/:id", "/admin/operations/:id"),
	moved("POST", "/admin/workers/operations/:id/cancel", "/admin/operations/:id/cancel"),
	moved("POST", "/admin/workers/operations/:id/resume", "/admin/operations/:id/resume"),
	moved("GET", "/admin/maintenance/status/:id", "/admin/operations/:id"),
	moved("GET", "/admin/trickplay/operations/:id/report", "/admin/operations/:id/report"),
	// System diagnostics and caches.
	moved("GET", "/admin/stats", "/admin/system"),
	moved("GET", "/admin/resources", "/admin/system/resources"),
	moved("GET", "/admin/cache-stats", "/admin/system/caches"),
	moved("POST", "/admin/image-cache/purge", "/admin/system/caches/images", { as: "DELETE" }),
	moved("GET", "/admin/processes", "/admin/system/processes"),
	moved("GET", "/admin/ffmpeg-capabilities", "/admin/system/ffmpeg"),
	moved("POST", "/admin/ffmpeg-capabilities/refresh", "/admin/system/ffmpeg/refresh"),
	moved("GET", "/admin/network/remote-access", "/admin/system/remote-access"),
	moved("GET", "/admin/filesystem/browse", "/admin/directories"),
	// The peek can skip the guard dispatch, so the route keeps the budget its 1.6
	// registration carried (the 1.7 target has its own limiter only when dispatched).
	{
		method: "POST",
		from: "/admin/refresh-metadata",
		run: refreshMetadataLegacy,
		route: { rateLimit: routeLimit("admin-metadata-refresh", 5) },
	},
	moved("GET", "/admin/logs/files", "/admin/log-files"),
	// Settings previews are dry runs of the real action.
	moved("POST", "/admin/announcement", "/admin/announcement", { as: "PUT" }),
	moved("POST", "/admin/settings/import/preview", "/admin/settings/import", { body: DRY_RUN }),
	moved("POST", "/admin/settings/reset/preview", "/admin/settings/reset", { body: DRY_RUN }),
	// Storage: backups, trickplay, derivatives, downloads.
	moved("GET", "/admin/backups/targets", "/admin/backup-targets"),
	moved("POST", "/admin/backups/targets/:id/test", "/admin/backup-targets/:id/test"),
	moved("POST", "/admin/backups/targets/:id/run", "/admin/backup-targets/:id/run"),
	moved("GET", "/admin/trickplay/stats", "/admin/trickplay"),
	moved("GET", "/admin/trickplay/artifacts/stats", "/admin/trickplay/artifacts"),
	moved("POST", "/admin/trickplay/media/delete", "/admin/trickplay/bulk-delete", {
		body: (p) => ({ ids: bodyField(p.body, "mediaFileIds"), dryRun: bodyField(p.body, "dryRun") }),
	}),
	moved("DELETE", "/admin/trickplay/media/:id", "/media-files/:id/trickplay"),
	moved("POST", "/admin/trickplay/generate/:id", "/media-files/:id/trickplay"),
	moved("POST", "/admin/trickplay/generate-all", "/admin/trickplay/bulk-generate"),
	moved("POST", "/admin/trickplay/regenerate", "/admin/trickplay/bulk-regenerate"),
	moved("POST", "/admin/derivatives/trickplay/migrate", "/admin/derivatives/trickplay/bulk-migrate"),
	moved("GET", "/admin/derivatives/summary", "/admin/derivatives"),
	moved("POST", "/admin/derivatives/trickplay/orphans", "/admin/derivatives/trickplay/orphans/bulk-delete"),
	moved("GET", "/admin/downloads/jobs", "/admin/downloads"),
	moved("DELETE", "/admin/downloads/jobs/:id", "/admin/downloads/:id"),
	// Curation: the list-taking actions became bulk routes.
	moved("POST", "/admin/curation/block", "/admin/curation/findings/bulk-block"),
	moved("POST", "/admin/curation/findings/ignore", "/admin/curation/findings/bulk-ignore"),
	moved("POST", "/admin/curation/findings/match", "/admin/curation/findings/bulk-match"),
	// The 1.6 route answered from a private 4-second response cache; keep the same budget on the compat route.
	{
		method: "GET",
		from: "/admin/dashboard-view",
		route: { cache: { maxAge: 4, private: true }, deduplicate: true },
		run: (request, _parts, dispatch) => composeDashboardView(request, dispatch),
	},
	moved("POST", "/admin/workers/purge-history", "/admin/jobs/bulk-delete"),
	{
		method: "DELETE",
		from: "/admin/logs",
		to: (p) => ({ method: "DELETE", path: `/admin/log-files/${enc(p.query.get("fileId") ?? "")}` }),
		reply: successReply,
	},
	moved("PUT", "/admin/plugins/:pluginId/csp", "/admin/plugins/:pluginId", {
		as: "PATCH",
		body: (p) => ({ cspEnabled: isRecord(p.body) ? p.body.enabled : undefined }),
	}),
	// Updates: one install route with a target and a dry run.
	moved("GET", "/admin/update/status", "/admin/update"),
	moved("POST", "/admin/update/install/preview", "/admin/update/install", { body: DRY_RUN }),
	moved("POST", "/admin/update/install-all/preview", "/admin/update/install", { body: withBody({ target: "all", dryRun: true }) }),
	moved("POST", "/admin/update/install-all", "/admin/update/install", { body: withBody({ target: "all", dryRun: false }) }),
	moved("POST", "/admin/update/rollback/preview", "/admin/update/rollback", { body: DRY_RUN }),
	// Plugins.
	moved("POST", "/admin/plugins/reload", "/admin/plugins/bulk-reload"),
	moved("POST", "/admin/plugins/:pluginId/enable", "/admin/plugins/:pluginId", { as: "PATCH", body: () => ({ enabled: true }) }),
	moved("POST", "/admin/plugins/:pluginId/disable", "/admin/plugins/:pluginId", { as: "PATCH", body: () => ({ enabled: false }) }),
	moved("PUT", "/admin/plugins/:pluginId/pin", "/admin/plugins/:pluginId", { as: "PATCH" }),
	moved("POST", "/admin/plugins/bulk", "/admin/plugins/bulk-update", {
		body: (p) => ({ ids: bodyField(p.body, "pluginIds"), patch: { enabled: bodyField(p.body, "enabled") } }),
		reply: pluginsBulkReply,
	}),
	moved("POST", "/admin/plugins/:pluginId/grant/approve", "/admin/plugins/:pluginId/grant", {
		as: "PUT",
		body: () => ({ approved: true }),
	}),
	moved("POST", "/admin/plugins/:pluginId/grant/revoke", "/admin/plugins/:pluginId/grant", {
		as: "PUT",
		body: () => ({ approved: false }),
	}),
	moved("POST", "/admin/plugins/:pluginId/config/reset", "/admin/plugins/:pluginId/config", { as: "DELETE" }),
	moved("GET", "/admin/plugins/operations/stats", "/admin/plugins/call-stats"),
	moved("POST", "/admin/plugins/operations/:pluginId/reset", "/admin/plugins/:pluginId/call-stats", { as: "DELETE" }),
	moved("GET", "/admin/plugins/repositories", "/admin/plugin-repositories"),
	moved("POST", "/admin/plugins/repositories", "/admin/plugin-repositories"),
	moved("PATCH", "/admin/plugins/repositories/:id", "/admin/plugin-repositories/:id"),
	moved("DELETE", "/admin/plugins/repositories/:id", "/admin/plugin-repositories/:id"),
	moved("POST", "/admin/plugins/repositories/:id/refresh", "/admin/plugin-repositories/:id/refresh"),
	moved("GET", "/admin/plugins/catalog", "/admin/plugin-catalog"),
	moved("POST", "/admin/plugins/catalog/install", "/admin/plugins"),
	moved("POST", "/admin/plugins/validate", "/admin/plugins/uploads/validate", { raw: true }),
	moved("POST", "/admin/database/backups/upload", "/admin/database/backups", { raw: true }),
	moved("GET", "/admin/providers", "/providers"),
	moved("PATCH", "/admin/providers/:providerId", "/providers/:providerId"),
	moved("PUT", "/admin/providers/order", "/providers/order"),
	moved("GET", "/admin/profile-policies", "/profile-policies"),
	moved("POST", "/admin/profile-policies", "/profile-policies"),
	moved("GET", "/admin/profile-policies/rules", "/profile-policies/rules"),
	moved("GET", "/admin/profile-policies/templates", "/profile-policies/templates"),
	moved("GET", "/admin/profile-policies/ratings", "/profile-policies/ratings"),
	moved("PATCH", "/admin/profile-policies/:id", "/profile-policies/:id"),
	moved("DELETE", "/admin/profile-policies/:id", "/profile-policies/:id"),
	moved("PATCH", "/admin/collections/:collectionId", "/collections/:collectionId"),
	moved("PUT", "/admin/collections/:collectionId/order", "/collections/:collectionId/order"),
	// The split preview is the same route with `dryRun: true`.
	moved("POST", "/admin/metadata/:id/split/preview", "/metadata/:id/split", { body: DRY_RUN }),
	moved("POST", "/admin/metadata/:id/split", "/metadata/:id/split"),
	moved("POST", "/admin/metadata/:id/merge/preview", "/metadata/:id/merge", { body: DRY_RUN }),
	moved("POST", "/admin/metadata/:id/merge", "/metadata/:id/merge"),
];
