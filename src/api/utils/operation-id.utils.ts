import { isRecord } from "@/utils/types/type.utils";

const HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const WORD_SEPARATOR = /[^A-Za-z0-9]+/;

function pascal(segment: string): string {
	return segment
		.split(WORD_SEPARATOR)
		.filter(Boolean)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join("");
}

function pathPart(segment: string): string {
	if (segment.startsWith(":")) return `By${pascal(segment.slice(1))}`;
	if (segment === "*") return "Wildcard";

	return pascal(segment);
}

/**
 * The operation id of a route nobody named: the lower-case method followed by the path in PascalCase, a path
 * parameter as `By<Param>` (`GET /v1/me/downloads/:jobId` is `getV1MeDownloadsByJobId`). Stable as long as the route
 * does not move, and unique because a method and path pair is unique.
 */
export function deriveOperationId(method: string, path: string): string {
	return `${method.toLowerCase()}${path
		.split("/")
		.filter(Boolean)
		.map((segment) => pathPart(segment))
		.join("")}`;
}

interface RouteHolder {
	readonly routes: object;
}

/** Gives every route of the app without an explicit `detail.operationId` the derived one, so the published spec names every operation. */
export function assignOperationIds(app: RouteHolder): void {
	for (const route of Object.values(app.routes)) {
		if (!(isRecord(route) && typeof route.method === "string" && HTTP_METHODS.has(route.method) && typeof route.path === "string"))
			continue;
		if (!isRecord(route.hooks)) continue;

		const detail = isRecord(route.hooks.detail) ? route.hooks.detail : {};
		if (typeof detail.operationId === "string") continue;

		route.hooks.detail = { ...detail, operationId: deriveOperationId(route.method, route.path) };
	}
}
