import { enc, type LegacyMethod, queryRecord, type Rewrite } from "./api-1-6.utils";

const METHODS: readonly LegacyMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/**
 * 1.6 mounted the HTTP routes a plugin defines at `/plugins/:pluginId` and `/plugins/:pluginId/*`; 1.7 mounts them at
 * `/ext/:pluginId/*`. A client built for 1.6 (a plugin's own page script, a companion app) keeps calling the old
 * path, so the whole suffix, the query and the body bytes go to the plugin unchanged.
 */
function pluginRoute(method: LegacyMethod, from: string, suffix: (wildcard: string) => string): Rewrite {
	return {
		method,
		from,
		to: (parts) => ({
			method,
			path: `/ext/${enc(parts.params.pluginId ?? "")}${suffix(parts.params["*"] ?? "")}`,
			query: queryRecord(parts.query),
			raw: method !== "GET",
		}),
	};
}

export const EXT_REWRITES: readonly Rewrite[] = METHODS.flatMap((method) => [
	pluginRoute(method, "/plugins/:pluginId", () => ""),
	pluginRoute(method, "/plugins/:pluginId/*", (wildcard) => `/${wildcard}`),
]);
