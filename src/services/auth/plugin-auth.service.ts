import type { LoginResponse, User } from "@reelvault/sdk/common";
import type { PluginAuthResult } from "@reelvault/sdk/plugin";
import { serverConfig } from "@/config/server/server.config";
import { issueSession } from "@/integrations/better-auth/better-auth.session";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { pluginAuthRepository } from "@/repositories/plugin-auth.repository";
import { usersRepository } from "@/repositories/users.repository";
import { recordAuditSafe } from "@/services/admin/admin-audit.service";
import { toPublicUser } from "@/services/auth/auth.service";
import { pluginAuthProviderBus } from "@/system/extensions/plugin.auth-providers";
import { rewriteCookieDomain } from "@/utils/cookie-domain.utils";
import { DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { normalizeLower } from "@/utils/type.utils";

/** An external identity provider call must not hold a login request open. */
const PLUGIN_AUTH_TIMEOUT_MS = 5_000;

export interface PluginProviderSummary {
	id: string;
	displayName: string;
}

export interface PluginLoginInput {
	username: string;
	password: string;
}

/** A ban without an expiry holds until it is lifted; a timed ban ends once its expiry has passed. */
function isBlocked(user: User): boolean {
	return user.banned && (!user.banExpires || user.banExpires.getTime() > Date.now());
}

/**
 * Public plugin authentication: enumerates enabled identity sources and turns a
 * successful provider answer into a normal ReelVault session. Plugins never see
 * the user table and never mint tokens; the host owns mapping, policy and audit.
 */
export class AuthPluginService {
	readonly serviceName = "AuthPluginService";
	readonly logger = createLogger("AuthPluginService");
	private readonly sessionIssuer: typeof issueSession;

	constructor(sessionIssuer: typeof issueSession = issueSession) {
		this.sessionIssuer = sessionIssuer;
	}

	/** Only providers of enabled plugins are advertised — id and display name, nothing from config. */
	listProviders(): PluginProviderSummary[] {
		return pluginAuthProviderBus
			.list()
			.filter((provider) => pluginRegistry.get(provider.pluginId)?.state === "enabled")
			.map(({ id, displayName }) => ({ id, displayName }));
	}

	async login(providerId: string, input: PluginLoginInput, request: Request): Promise<Response> {
		return await runSafely(
			this,
			"login",
			async () => {
				const provider = pluginAuthProviderBus.get(providerId);
				if (!provider || pluginRegistry.get(provider.pluginId)?.state !== "enabled") {
					throw new DomainError("not_found", `Plugin auth provider not found: ${providerId}`, {
						code: "auth.plugin_provider_unknown",
						params: { providerId },
					});
				}

				// Credentials are verified before any user lookup, so the response cannot
				// reveal whether a submitted identity exists in the local user table.
				const result = await pluginAuthProviderBus.authenticate(
					providerId,
					{ username: input.username, password: input.password },
					PLUGIN_AUTH_TIMEOUT_MS,
					request.signal,
				);
				if (!result) throw new DomainError("unauthorized", "Invalid plugin credentials", { code: "auth.invalid_credentials" });

				const user = await this.resolveUser(providerId, result);
				if (!user) {
					throw new DomainError("unauthorized", "No ReelVault account for this identity", { code: "auth.plugin_user_unknown" });
				}

				if (isBlocked(user)) {
					throw new DomainError("forbidden", "This account is blocked", { code: "auth.user_banned" });
				}

				// Better Auth creates the second-factor challenge in an after-hook of
				// /sign-in/*, which needs a password. A plugin login therefore never
				// issues a session for a 2FA account — it must use the password flow.
				if (user.twoFactorEnabled || serverConfig.auth.enforceTwoFactor) {
					throw new DomainError("forbidden", "Two-factor authentication is required for this account", {
						code: "auth.two_factor_required",
					});
				}

				// awaits: sequential — the session is issued before the identity mapping so a failed link does not fail the login; the mapping is stored before the reply so later logins resolve it even if the email changes.
				const { signedToken, cookies } = await this.sessionIssuer(user.id);
				await pluginAuthRepository.link(providerId, result.externalId, user.id).catch((error: unknown) => {
					this.logger.warn("Could not store plugin identity mapping", { pluginId: provider.pluginId, providerId, error });
				});

				recordAuditSafe(
					{
						action: "create",
						resourceType: "auth.plugin_login",
						resourceId: user.id,
						after: { providerId },
						context: { actorUserId: user.id, headers: request.headers, sourcePluginId: provider.pluginId },
					},
					this.logger,
				);

				return this.sessionResponse(signedToken, user, cookies, request);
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

	/** Email wins; the stable external-id mapping covers accounts whose address changed upstream. */
	private async resolveUser(providerId: string, result: PluginAuthResult): Promise<User | undefined> {
		if (result.email) {
			const byEmail = await usersRepository.findByEmail(normalizeLower(result.email));
			if (byEmail) return byEmail;
		}

		const mappedUserId = await pluginAuthRepository.findUserId(providerId, result.externalId);
		if (mappedUserId) return await usersRepository.findById(mappedUserId);

		return undefined;
	}

	/** The same JSON token + session cookies a normal login returns, with the request's cookie-domain rewrite. */
	private sessionResponse(token: string, user: User, cookies: readonly string[], request: Request): Response {
		const body: LoginResponse = { token, user: toPublicUser(user), redirect: false };
		const headers = new Headers({ "Content-Type": "application/json" });
		for (const cookie of cookies) headers.append("Set-Cookie", cookie);

		return rewriteCookieDomain(new Response(JSON.stringify(body), { status: 200, headers }), request.headers.get("origin"));
	}
}

export const authPluginService = new AuthPluginService();
