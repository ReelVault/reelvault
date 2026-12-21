import { randomBytes } from "node:crypto";

import type { LoginResponse, User } from "@reelvault/sdk/common";
import type {
	PluginAuthBeginInput,
	PluginAuthBeginResult,
	PluginAuthClaims,
	PluginAuthMethod,
	PluginAuthResult,
} from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { issueSession } from "@/integrations/better-auth/better-auth.session";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { pluginAuthRepository } from "@/repositories/plugins/plugin-auth.repository";
import { type UserRow, usersRepository } from "@/repositories/users/users.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import { runBeforeUserLogin } from "@/services/auth/auth.hooks";
import { toPublicUser } from "@/services/auth/auth.service";
import { assertTwoFactorLoginAllowed } from "@/services/auth/two-factor/two-factor.policy";
import { pluginAuthProviderBus } from "@/system/extensions/plugin.auth-providers";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";
import { normalizeAccountRole } from "@/utils/auth/role.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { getStampedClientIp } from "@/utils/http/client-ip.utils";
import { rewriteCookieDomain } from "@/utils/http/cookie-domain.utils";
import { parseOriginUrl } from "@/utils/http/http.utils";
import { isOriginAllowed, resolvePublicOrigin } from "@/utils/http/origin-trust.utils";
import { assertPluginAuthFlowCookie } from "@/utils/http/plugin-auth-flow.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { normalizeLower } from "@/utils/types/type.utils";

/** An external identity provider call must not hold a login request open. */
const PLUGIN_AUTH_TIMEOUT_MS = 5_000;
/** Host-generated redirect state is single-use and short-lived. */
const FLOW_STATE_TTL_MS = 60_000;
/** Bounds in-memory flow state when anonymous clients abandon challenges. */
const MAX_PENDING_FLOWS = 500;

export interface PluginProviderSummary {
	id: string;
	displayName: string;
	/** Public flow descriptors; additive to the original id/display-name response. */
	methods: PluginAuthMethod[];
}

export interface PluginBeginInput {
	methodId: string;
	/**
	 * Optional callback supplied by the client. Only its origin is read, and only when that origin is a
	 * configured trusted origin; the host always builds the callback path itself. An untrusted origin is refused.
	 */
	redirectUri?: string | undefined;
}

export interface PluginCompleteInput {
	methodId: string;
	/** Host-issued state for a redirect flow. */
	state?: string | undefined;
	/** Optional echo of the redirect target used at begin; when supplied it must match that target exactly. */
	redirectUri?: string | undefined;
	/** Authorization code echoed by the external provider. */
	code?: string | undefined;
	/** Device code issued by the begin step of a device flow. */
	deviceCode?: string | undefined;
	params?: Readonly<Record<string, string>> | undefined;
}

interface PendingFlow {
	providerId: string;
	methodId: string;
	type: "redirect" | "device";
	/** The trusted callback begin handed to the provider; completion must present the same target. */
	redirectUri: string;
	deviceCode?: string | undefined;
	expiresAt: number;
}

interface CompleteLoginInput {
	providerId: string;
	methodId: string;
	identity: PluginAuthResult;
	claims: PluginAuthClaims | undefined;
	pluginId: string;
	request: Request;
}

interface SuccessAuditInput {
	providerId: string;
	methodId: string;
	user: User;
	pluginId: string;
	request: Request;
	claims: PluginAuthClaims | undefined;
}

/** The stored row fills the SDK user DTO: timestamps serialize to ISO at this boundary. */
function toSdkUser(row: UserRow): User {
	return {
		...row,
		role: normalizeAccountRole(row.role),
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
		banExpires: row.banExpires?.toISOString() ?? null,
	};
}

/** A ban without an expiry holds until it is lifted; a timed ban ends once its expiry has passed. */
function isBlocked(user: User): boolean {
	return user.banned && (!user.banExpires || new Date(user.banExpires).getTime() > Date.now());
}

/** Scheme + host of a parsed URL — the origin key for schemes whose `URL.origin` is the string "null". */
function urlOrigin(url: URL): string {
	return `${url.protocol}//${url.host}`;
}

/**
 * The redirect target handed to the provider is built by the host on a trusted origin: the configured
 * public URL, a configured host/origin rule, an explicitly trusted local origin, or the request's own
 * host when that host is trusted in its own right ({@link isOriginAllowed}). The caller-supplied URI
 * contributes at most an origin, and only one that passes the same trust rules — the raw `Origin`
 * header and the Host-derived request URL are never trusted merely for agreeing with each other, so an
 * attacker who controls both cannot bind a flow to their own redirect target. The callback path is
 * always the host's fixed one. Returns `undefined` when no trusted origin can be named.
 */
function trustedCallbackUri(request: Request, providerId: string, supplied: string | undefined): string | undefined {
	const callbackPath = `/v1/auth/providers/${providerId}/callback`;
	if (supplied) {
		const url = parseOriginUrl(supplied);
		if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return undefined;
		if (!isOriginAllowed(url.origin, undefined, request.url)) return undefined;

		return `${url.origin}${callbackPath}`;
	}

	let configured: string | undefined;
	try {
		configured = resolvePublicOrigin(request);
	} catch {
		configured = undefined;
	}
	if (configured && isOriginAllowed(configured, undefined, request.url)) return `${configured}${callbackPath}`;

	const headerOrigin = request.headers.get("origin");
	if (!(headerOrigin && isOriginAllowed(headerOrigin, undefined, request.url))) return undefined;

	const parsed = parseOriginUrl(headerOrigin);

	return parsed ? `${urlOrigin(parsed)}${callbackPath}` : undefined;
}

/**
 * Public plugin authentication: enumerates enabled identity sources, runs the
 * host-controlled redirect/device handshake and turns a proved external identity
 * into a normal ReelVault session. Plugins never see the user table, never mint
 * tokens and never own session policy; the host maps, validates and audits.
 */
export class AuthPluginService {
	readonly serviceName = "AuthPluginService";
	readonly logger = createLogger("AuthPluginService");
	private readonly sessionIssuer: typeof issueSession;
	private readonly pending = new Map<string, PendingFlow>();

	constructor(sessionIssuer: typeof issueSession = issueSession) {
		this.sessionIssuer = sessionIssuer;
	}

	/** Only providers of enabled plugins are advertised — public flow descriptors, no config or secrets. */
	listProviders(): PluginProviderSummary[] {
		return pluginAuthProviderBus
			.list()
			.filter((provider) => pluginRegistry.get(provider.pluginId)?.state === "enabled")
			.map(({ id, displayName, methods }) => ({ id, displayName, methods: [...methods] }));
	}

	async login(providerId: string, input: PluginLoginInput, request: Request): Promise<Response> {
		return await runSafely(
			this,
			"login",
			async () => {
				try {
					const provider = this.activeProvider(providerId);

					// Credentials are verified before any user lookup, so the response cannot
					// reveal whether a submitted identity exists in the local user table.
					const result = await pluginAuthProviderBus.authenticate(
						providerId,
						{ username: input.username, password: input.password },
						PLUGIN_AUTH_TIMEOUT_MS,
						request.signal,
					);
					if (!result) throw new DomainError("unauthorized", "Invalid plugin credentials", { code: "auth.invalid_credentials" });

					const claims = await pluginAuthProviderBus.mapClaims(providerId, result, PLUGIN_AUTH_TIMEOUT_MS);

					return await this.completeLogin({
						providerId,
						methodId: "password",
						identity: result,
						claims,
						pluginId: provider.pluginId,
						request,
					});
				} catch (error) {
					this.auditFailure(providerId, "password", request, error);
					throw error;
				}
			},
			{
				expectedErrorCodes: [
					"auth.invalid_credentials",
					"auth.plugin_user_unknown",
					"auth.user_banned",
					"auth.two_factor_required",
					"auth.plugin_provider_unknown",
				],
			},
		);
	}

	/** Starts a redirect/device flow and returns the plugin's challenge with a host-generated single-use state. */
	async begin(providerId: string, input: PluginBeginInput, request: Request): Promise<PluginAuthBeginResult> {
		return await runSafely(
			this,
			"begin",
			async () => {
				const provider = this.activeProvider(providerId);
				const method = this.method(provider.methods, input.methodId);
				if (method.type === "password") {
					throw new DomainError("validation", "This method uses the password login route", {
						code: "auth.plugin_flow_unavailable",
					});
				}

				const redirectUri = trustedCallbackUri(request, providerId, input.redirectUri);
				if (!redirectUri) {
					throw new DomainError("validation", "Redirect target must be a trusted origin", { code: "auth.plugin_redirect_uri_invalid" });
				}

				this.pruneFlows();
				if (this.pending.size >= MAX_PENDING_FLOWS) {
					throw new DomainError("too_many_requests", "Too many pending plugin logins", { code: "auth.plugin_flow_limit" });
				}

				const state = randomBytes(24).toString("base64url");
				const beginInput: PluginAuthBeginInput = { methodId: method.id, state, redirectUri };
				const challenge = await pluginAuthProviderBus.begin(providerId, beginInput, PLUGIN_AUTH_TIMEOUT_MS, request.signal);
				if (!challenge || challenge.type !== method.type) {
					throw new DomainError("unauthorized", "Plugin auth flow could not start", { code: "auth.plugin_begin_failed" });
				}

				const key = challenge.type === "device" ? challenge.deviceCode : state;
				const expiresAt = Date.now() + (challenge.type === "device" ? challenge.expiresIn * 1_000 : FLOW_STATE_TTL_MS);
				this.pending.set(key, {
					providerId,
					methodId: method.id,
					type: method.type,
					redirectUri,
					...(challenge.type === "device" ? { deviceCode: challenge.deviceCode } : {}),
					expiresAt,
				});

				return challenge;
			},
			{
				expectedErrorCodes: [
					"auth.plugin_provider_unknown",
					"auth.plugin_method_unknown",
					"auth.plugin_flow_unavailable",
					"auth.plugin_redirect_uri_invalid",
					"auth.plugin_flow_limit",
					"auth.plugin_begin_failed",
				],
				logContext: { providerId },
			},
		);
	}

	/** Consumes the stored challenge, proves the external identity and issues a ReelVault session. */
	async complete(providerId: string, input: PluginCompleteInput, request: Request): Promise<Response> {
		return await runSafely(
			this,
			"complete",
			async () => {
				try {
					return await this.completeImpl(providerId, input, request);
				} catch (error) {
					this.auditFailure(providerId, input.methodId, request, error);
					throw error;
				}
			},
			{
				expectedErrorCodes: [
					"auth.plugin_provider_unknown",
					"auth.plugin_method_unknown",
					"auth.plugin_flow_unavailable",
					"auth.plugin_redirect_uri_invalid",
					"auth.plugin_state_invalid",
					"auth.plugin_state_expired",
					"auth.plugin_device_code_invalid",
					"auth.plugin_device_code_expired",
					"auth.plugin_identity_unverified",
					"auth.plugin_user_unknown",
					"auth.user_banned",
					"auth.two_factor_required",
				],
				logContext: { providerId },
			},
		);
	}

	/** Validates the stored challenge, then hands the proved identity to the shared login tail. */
	private async completeImpl(providerId: string, input: PluginCompleteInput, request: Request): Promise<Response> {
		const provider = this.activeProvider(providerId);
		const method = this.method(provider.methods, input.methodId);
		if (method.type === "password") {
			throw new DomainError("validation", "This method uses the password login route", {
				code: "auth.plugin_flow_unavailable",
			});
		}

		const invalidCode = method.type === "redirect" ? "auth.plugin_state_invalid" : "auth.plugin_device_code_invalid";
		const key = method.type === "redirect" ? input.state : input.deviceCode;
		const expiredCode = method.type === "redirect" ? "auth.plugin_state_expired" : "auth.plugin_device_code_expired";
		if (!key) throw new DomainError("validation", "Missing flow challenge", { code: invalidCode });

		const flow = this.pending.get(key);
		if (!flow) throw new DomainError("validation", "Unknown or already used flow challenge", { code: invalidCode });
		if (flow.providerId !== providerId || flow.methodId !== method.id || flow.type !== method.type) {
			throw new DomainError("validation", "Flow challenge belongs to another provider or method", { code: invalidCode });
		}
		if (Date.now() > flow.expiresAt) {
			this.pending.delete(key);

			throw new DomainError("validation", "Flow challenge expired", { code: expiredCode });
		}
		// The challenge must be completed by the browser that started it: the signed flow cookie ties
		// the pending state to that browser, closing a login-CSRF callback from an attacker-started flow.
		assertPluginAuthFlowCookie(request, providerId, key, invalidCode);
		// Completion must present the same trusted redirect begin handed to the provider: an echoed
		// redirect target must match the stored one exactly, and a redirect completion arriving with
		// an Origin must come from that target's origin. Device flows carry no redirect target, and a
		// caller without an Origin header (a native client) is bound by the single-use challenge alone.
		if (input.redirectUri !== undefined && input.redirectUri !== flow.redirectUri) {
			throw new DomainError("validation", "Redirect target does not match the begin step", { code: "auth.plugin_redirect_uri_invalid" });
		}
		if (method.type === "redirect") {
			const origin = request.headers.get("origin");
			const parsedOrigin = origin ? parseOriginUrl(origin) : undefined;
			const redirectOrigin = parseOriginUrl(flow.redirectUri);
			if (origin && (!(parsedOrigin && redirectOrigin) || urlOrigin(parsedOrigin) !== urlOrigin(redirectOrigin))) {
				throw new DomainError("validation", "Redirect target does not match the begin step", { code: "auth.plugin_redirect_uri_invalid" });
			}
		}
		// Consume before calling the provider: a failed or replayed attempt cannot be retried.
		this.pending.delete(key);

		const identity = await pluginAuthProviderBus.complete(providerId, input, PLUGIN_AUTH_TIMEOUT_MS, request.signal);
		if (!identity) {
			throw new DomainError("unauthorized", "External identity could not be verified", { code: "auth.plugin_identity_unverified" });
		}

		const claims = await pluginAuthProviderBus.mapClaims(providerId, identity, PLUGIN_AUTH_TIMEOUT_MS);

		return await this.completeLogin({ providerId, methodId: method.id, identity, claims, pluginId: provider.pluginId, request });
	}

	/** Shared tail of both flows: resolve, guard, apply host-approved claims, issue the session, audit. */
	private async completeLogin(input: CompleteLoginInput): Promise<Response> {
		const { providerId, methodId, identity, pluginId, request } = input;
		// A role claim is honoured only when the administrator opted in (auth.pluginRoleClaims); the rest of the
		// login, including the policy check and the audit, sees the claims with the role removed otherwise.
		const claims: PluginAuthClaims | undefined = input.claims && {
			...input.claims,
			role: serverConfig.auth.pluginRoleClaims ? input.claims.role : undefined,
		};
		const user = await this.resolveUser(providerId, identity);
		if (!user) {
			throw new DomainError("unauthorized", "No ReelVault account for this identity", { code: "auth.plugin_user_unknown" });
		}

		if (isBlocked(user)) {
			throw new DomainError("forbidden", "This account is blocked", { code: "auth.user_banned" });
		}

		// Better Auth creates the second-factor challenge in an after-hook of
		// /sign-in/*, which needs a password. A plugin login therefore never
		// issues a session for a 2FA account — it must use the password flow.
		// Every other account goes through the same mode/grace decision as a
		// password login. A claim that promotes to admin counts as an admin for
		// this decision, so an identity provider cannot grant an exempt admin.
		const roleForPolicy = claims?.role === "admin" ? "admin" : user.role;
		assertTwoFactorLoginAllowed({ ...user, role: roleForPolicy });
		if (user.twoFactorEnabled) {
			throw new DomainError("forbidden", "Two-factor authentication is required for this account", {
				code: "auth.two_factor_required",
			});
		}

		// Before any claim is written, so a refused login changes nothing on the account.
		// The login hook must refuse before any claim is written or session issued.
		if (pluginHookBus.hasHandlers(PLUGIN_HOOK_NAMES.userLogin)) {
			await runBeforeUserLogin({ userId: user.id, email: user.email, ip: getStampedClientIp(request.headers), method: "plugin" });
		}
		// awaits: sequential — the claims are written before the account row is re-read for the session
		await pluginAuthRepository.applyClaims(user.id, {
			displayName: claims?.displayName,
			promoteToAdmin: claims?.role === "admin",
		});
		const currentRow = await usersRepository.findById(user.id);
		const currentUser = currentRow ? toSdkUser(currentRow) : user;

		// awaits: sequential — the session is issued before the identity mapping so a failed link does not fail the login; the mapping is stored before the reply so later logins resolve it even if the email changes.
		const { signedToken, cookies } = await this.sessionIssuer(currentUser.id, undefined, undefined, {
			ipAddress: getStampedClientIp(request.headers),
			userAgent: request.headers.get("user-agent"),
		});
		await pluginAuthRepository.link(providerId, identity.externalId, user.id).catch((error: unknown) => {
			this.logger.warn("Could not store plugin identity mapping", { pluginId, providerId, error });
		});

		this.auditSuccess({ providerId, methodId, user: currentUser, pluginId, request, claims });
		pluginEventBus.publish("user.logged-in", { userId: currentUser.id, method: "plugin" });

		return this.sessionResponse(signedToken, currentUser, cookies, request);
	}

	private activeProvider(providerId: string) {
		const provider = pluginAuthProviderBus.get(providerId);
		if (!provider || pluginRegistry.get(provider.pluginId)?.state !== "enabled") {
			throw new DomainError("not_found", `Plugin auth provider not found: ${providerId}`, {
				code: "auth.plugin_provider_unknown",
				params: { providerId },
			});
		}

		return provider;
	}

	private method(methods: readonly PluginAuthMethod[], methodId: string): PluginAuthMethod {
		const method = methods.find((candidate) => candidate.id === methodId);
		if (!method) {
			throw new DomainError("validation", `Plugin auth method not found: ${methodId}`, {
				code: "auth.plugin_method_unknown",
				params: { methodId },
			});
		}

		return method;
	}

	private pruneFlows(): void {
		const now = Date.now();
		for (const [key, flow] of this.pending) {
			if (now > flow.expiresAt) this.pending.delete(key);
		}
	}

	private auditSuccess(input: SuccessAuditInput): void {
		const { providerId, methodId, user, pluginId, request, claims } = input;
		recordAuditSafe(
			{
				action: "create",
				resourceType: "auth.plugin_login",
				resourceId: user.id,
				after: {
					providerId,
					methodId,
					outcome: "success",
					...(claims?.role ? { role: claims.role } : {}),
					...(claims?.groups ? { groups: [...claims.groups] } : {}),
				},
				context: { actorUserId: user.id, headers: request.headers, sourcePluginId: pluginId },
			},
			this.logger,
		);
	}

	/** Failure audits carry a stable reason code only — never credentials, challenges, tokens or raw claims. */
	private auditFailure(providerId: string, methodId: string, request: Request, error: unknown): void {
		const code = error instanceof DomainError ? error.code : "auth.plugin_login_failed";
		recordAuditSafe(
			{
				action: "create",
				resourceType: "auth.plugin_login",
				resourceId: providerId,
				after: { providerId, methodId, outcome: "failure", code },
				context: { headers: request.headers },
			},
			this.logger,
		);
	}

	/**
	 * A verified e-mail links to the local account with that address; an unverified one never does. The stable
	 * external-id mapping covers accounts whose address changed upstream, and it is the only match otherwise.
	 */
	private async resolveUser(providerId: string, result: PluginAuthResult): Promise<User | undefined> {
		if (result.email && result.emailVerified === true) {
			const byEmail = await usersRepository.findByEmail(normalizeLower(result.email));
			if (byEmail) return toSdkUser(byEmail);
		}

		const mappedUserId = await pluginAuthRepository.findUserId(providerId, result.externalId);
		if (mappedUserId) {
			const mapped = await usersRepository.findById(mappedUserId);

			return mapped ? toSdkUser(mapped) : undefined;
		}

		return undefined;
	}

	/** The same JSON token + session cookies a normal login returns, with the request's cookie-domain rewrite. */
	private sessionResponse(token: string, user: User, cookies: readonly string[], request: Request): Response {
		const body: LoginResponse = { token, user: toPublicUser(user), redirect: false };
		const headers = new Headers({ "Content-Type": "application/json" });
		for (const cookie of cookies) headers.append("Set-Cookie", cookie);

		return rewriteCookieDomain(
			new Response(JSON.stringify(body), { status: 200, headers }),
			request.headers.get("origin"),
			request.headers.get("host"),
		);
	}
}

export interface PluginLoginInput {
	username: string;
	password: string;
}

export const authPluginService = new AuthPluginService();
