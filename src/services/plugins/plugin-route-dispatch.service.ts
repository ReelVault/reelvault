import type { PluginRouteAccess } from "@reelvault/sdk/plugin";
import { serverConfig } from "@/config/server/server.config";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { PluginRouteValidationError, pluginRoutesRegistry } from "@/plugins/runtime/plugin.routes";
import { pluginUserData } from "@/services/plugins/plugin-data.service";
import type { DomainErrorParams } from "@/utils/domain.errors";
import { withTimeout } from "@/utils/promise.utils";

export interface PluginRouteDispatchInput {
	pluginId: string;
	method: string;
	path: string;
	query: Record<string, string>;
	headers?: Record<string, string> | undefined;
	body: unknown;
	user: { id: string; role?: string; profileId?: string };
}

export type PluginRouteDispatchResult =
	| { type: "success"; status: number; body: unknown; headers?: Record<string, string> | undefined }
	| { type: "not_found" }
	| { type: "forbidden"; message: string }
	| { type: "invalid_request"; message: string; params?: DomainErrorParams | undefined };

type RouteAuthorizationDenial = Extract<PluginRouteDispatchResult, { type: "forbidden" }>;

function denial(message: string): RouteAuthorizationDenial {
	return { type: "forbidden", message };
}

/**
 * Checks the access level of a plugin route.
 *
 * Exactly two authorization levels exist for plugin routes: "admin" requires the
 * admin role; "user" means any authenticated user — the plugin performs its own
 * resource scoping.
 */
async function authorize(userContext: { id: string; role?: string }, routeAccess: PluginRouteAccess) {
	if (!userContext.id) return denial("Authentication required");

	if (routeAccess === "admin") {
		if (userContext.role === "admin") return null;

		const user = await pluginUserData.findById(userContext.id);
		if (user?.role !== "admin") return denial("Admin role required for this plugin route");
	}

	return null;
}

/**
 * Credentials that authenticate the caller. A plugin runs in the server process and is not
 * a party to the session, so it receives the caller's identity as `user` and never the
 * session cookie, bearer token or API key that would let it act as the caller elsewhere.
 */
const CALLER_CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(["authorization", "cookie", "x-api-key"]);

function withoutCallerCredentials(headers: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!headers) return headers;

	return Object.fromEntries(Object.entries(headers).filter(([name]) => !CALLER_CREDENTIAL_HEADERS.has(name.toLowerCase())));
}

/** Resolves the route, checks the access level and forwards the request to the plugin. */
async function dispatch(input: PluginRouteDispatchInput): Promise<PluginRouteDispatchResult> {
	const resolvedRoute = pluginRoutesRegistry.resolve(input.pluginId, input.method, input.path);
	if (!resolvedRoute || pluginRegistry.get(input.pluginId)?.state !== "enabled") return { type: "not_found" };

	const authorization = await authorize(input.user, resolvedRoute.route.access ?? "user");
	if (authorization) return authorization;

	try {
		const response = await withTimeout(
			pluginRoutesRegistry.dispatch(resolvedRoute, {
				params: resolvedRoute.params,
				query: input.query,
				headers: withoutCallerCredentials(input.headers),
				body: input.body,
				user: {
					id: input.user.id,
					role: input.user.role ?? "user",
					profileId: input.user.profileId,
				},
			}),
			serverConfig.plugins.runtime.routeTimeoutMs,
			`plugin ${input.pluginId} route ${input.method} ${input.path}`,
		);

		return { type: "success", status: response.status ?? 200, body: response.body, headers: response.headers };
	} catch (error) {
		if (error instanceof PluginRouteValidationError) {
			return { type: "invalid_request", message: error.message, ...(error.params ? { params: error.params } : {}) };
		}

		throw error;
	}
}

/** The plugin route dispatcher. It owns no state, so it is a plain object of module functions. */
export const pluginRouteDispatchService = { dispatch };
