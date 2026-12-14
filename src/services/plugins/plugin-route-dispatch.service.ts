import type { ApiKeyScope } from "@reelvault/sdk/common";
import type { PluginHttpStream, PluginRouteAccess } from "@reelvault/sdk/plugin";
import { serverConfig } from "@/config/server/server.config";
import { type PluginRequestContext, runWithPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { PluginRouteValidationError, pluginRoutesRegistry } from "@/plugins/runtime/plugin.routes";
import { pluginUserData } from "@/services/plugins/plugin-data.service";
import { isAdminProfileRestricted } from "@/services/users/profiles/profile-policy.service";
import { withTimeout } from "@/utils/async/promise.utils";
import type { DomainErrorParams } from "@/utils/errors/domain.errors";

export interface PluginRouteDispatchInput {
	pluginId: string;
	method: string;
	path: string;
	query: Record<string, string>;
	headers?: Record<string, string> | undefined;
	body: unknown;
	/** Exact request bytes, for plugins that verify signatures over them. */
	rawBody?: Uint8Array | undefined;
	user: { id: string; role?: string; profileId?: string; apiKeyScope?: ApiKeyScope | undefined };
}

export type PluginRouteDispatchResult =
	| {
			type: "success";
			status: number;
			body: unknown;
			stream?: PluginHttpStream | undefined;
			headers?: Record<string, string> | undefined;
	  }
	| { type: "not_found" }
	| { type: "forbidden"; message: string; code?: string | undefined }
	| { type: "invalid_request"; message: string; params?: DomainErrorParams | undefined };

type RouteAuthorizationDenial = Extract<PluginRouteDispatchResult, { type: "forbidden" }>;

function denial(message: string, code?: string): RouteAuthorizationDenial {
	return { type: "forbidden", message, code };
}

/**
 * Checks the access level of a plugin route. Public routes need no session;
 * user routes need any authenticated account; admin routes need the admin role
 * on an account whose active profile does not lock switching.
 */
async function authorize(
	userContext: { id: string; role?: string; profileId?: string; apiKeyScope?: ApiKeyScope | undefined },
	routeAccess: PluginRouteAccess,
) {
	if (routeAccess === "public") return null;
	if (!userContext.id) return denial("Authentication required");

	if (routeAccess === "admin") {
		// Before the stored-role fallback below: a read-only key never acts as its creator-administrator.
		if (userContext.apiKeyScope === "read_only") return denial("This API key is read-only", "api_key.read_only");
		if (userContext.role !== "admin") {
			const user = await pluginUserData.findById(userContext.id);
			if (user?.role !== "admin") return denial("Admin role required for this plugin route");
		}
		if (await isAdminProfileRestricted(userContext.profileId)) {
			return denial("This profile's policy does not allow admin access", "auth.admin_profile_restricted");
		}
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

	// Fail closed: a route in the registry without a declared access level (registered before
	// scope validation existed, or written straight to the registry) requires an administrator.
	const authorization = await authorize(input.user, resolvedRoute.route.access ?? "admin");
	if (authorization) return authorization;

	const isPublic = resolvedRoute.route.access === "public";
	const context: PluginRequestContext = {
		pluginId: input.pluginId,
		// Public handlers never see a caller identity, and must not inherit its profile.
		user: isPublic
			? { id: "", role: "public" }
			: {
					id: input.user.id,
					role: input.user.role ?? "user",
					...(input.user.profileId ? { profileId: input.user.profileId } : {}),
				},
		...(isPublic || !input.user.profileId ? {} : { profileId: input.user.profileId }),
		isPublic,
	};

	try {
		const response = await runWithPluginRequestContext(context, () =>
			withTimeout(
				pluginRoutesRegistry.dispatch(resolvedRoute, {
					params: resolvedRoute.params,
					query: input.query,
					headers: withoutCallerCredentials(input.headers),
					body: input.body,
					rawBody: input.rawBody,
					isPublic,
					user: context.user,
				}),
				serverConfig.plugins.runtime.routeTimeoutMs,
				`plugin ${input.pluginId} route ${input.method} ${input.path}`,
			),
		);

		return {
			type: "success",
			status: response.status ?? 200,
			body: response.body,
			...(response.stream ? { stream: response.stream } : {}),
			headers: response.headers,
		};
	} catch (error) {
		if (error instanceof PluginRouteValidationError) {
			return { type: "invalid_request", message: error.message, ...(error.params ? { params: error.params } : {}) };
		}

		throw error;
	}
}

/** The plugin route dispatcher. It owns no state, so it is a plain object of module functions. */
export const pluginRouteDispatchService = { dispatch };
