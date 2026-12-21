import { isRecord } from "@/utils/types/type.utils";

import { bodyOf, type Dispatch, jsonOf, jsonResponse, NO_BYTES, targetRequest } from "./api-1-6.utils";

/**
 * 1.6 answered the admin dashboard in one `GET /admin/dashboard-view`. 1.7 has no such view, so this reads the six
 * resources the 1.6 server composed it from, with the same page sizes, and returns them in the 1.6 shape. A failed
 * read answers as itself, so a caller who may not read one of them gets that resource's own refusal.
 */
export async function composeDashboardView(request: Request, dispatch: Dispatch): Promise<Response> {
	const get = (path: string, query?: Record<string, string>): Promise<Response> =>
		dispatch(targetRequest(request, { method: "GET", path, query }, NO_BYTES, { parseAnswer: true }));
	const [stats, libraries, operations, audit, logs, update] = await Promise.all([
		get("/admin/system"),
		get("/libraries", { limit: "50" }),
		get("/admin/operations", { page: "1", limit: "8" }),
		get("/admin/audit", { page: "1", limit: "6" }),
		get("/admin/logs", { level: "warn,error,fatal", limit: "6" }),
		get("/admin/update"),
	]);
	const failed = [stats, libraries, operations, audit, logs, update].find((answer) => !answer.ok);
	if (failed) return failed;

	const librariesPage = await jsonOf(libraries);
	const rows = Array.isArray(librariesPage.data) ? librariesPage.data : [];

	return jsonResponse({
		stats: await bodyOf(stats),
		// The 1.6 contract predates local videos and reports them as movies.
		libraries: rows.map((row: unknown) => (isRecord(row) ? { ...row, type: row.type === "tv_shows" ? "tv_shows" : "movies" } : row)),
		operations: await bodyOf(operations),
		audit: await bodyOf(audit),
		logs: await bodyOf(logs),
		update: await bodyOf(update),
	});
}
