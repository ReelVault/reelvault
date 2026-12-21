import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import { betterAuth } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { admin, openAPI, twoFactor } from "better-auth/plugins";
import { eq } from "drizzle-orm";

import { AUTH_SESSION_LIFETIME_SECONDS, sessionLifetimeSeconds } from "@/config/definitions/system.definitions";
import { env, parseAppPublicUrl } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { revisionMemo } from "@/config/settings-revision.cache";
import { openBackupCodes, sealBackupCodes } from "@/integrations/better-auth/backup-codes.utils";
import { authSession, authUserCreated } from "@/integrations/better-auth/better-auth.ports";
import { loginObserverPlugin } from "@/integrations/better-auth/login-observer.plugin";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { hashAccountPassword, verifyAccountPassword } from "@/utils/crypto/password-hash.utils";
import { CLIENT_IP_HEADER } from "@/utils/http/client-ip.utils";
import { getTrustedOriginPatterns, isRequestOriginAllowed } from "@/utils/http/origin-trust.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

export const betterAuthLogger = createLogger("BetterAuth");

interface BetterAuthBaseUrlInput {
	appPublicUrl: string | undefined;
	appHost: string | undefined;
	appPort: number;
	appSecure?: "true" | "false" | undefined;
}

/** The absolute URL Better Auth builds callbacks and trusted-origin checks on. */
export function resolveBetterAuthBaseUrl(input: BetterAuthBaseUrlInput): { baseUrl: string; warning: string | undefined } {
	const publicUrl = parseAppPublicUrl(input.appPublicUrl)?.toString();
	if (publicUrl) return { baseUrl: publicUrl, warning: undefined };

	const configuredHost = input.appHost?.trim();
	const wildcardBind = configuredHost === "0.0.0.0" || configuredHost === "::";
	const host = configuredHost === undefined || configuredHost === "" || wildcardBind ? "localhost" : configuredHost;
	const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
	const scheme = input.appSecure === "true" ? "https" : "http";
	const baseUrl = `${scheme}://${urlHost}:${input.appPort}`;
	const warning = wildcardBind
		? `APP_HOST is a wildcard bind; Better Auth falls back to ${scheme}://localhost:${input.appPort}. Set APP_PUBLIC_URL or APP_HOST for a stable base URL.`
		: undefined;

	return { baseUrl, warning };
}

const resolvedBaseUrl = resolveBetterAuthBaseUrl({
	appPublicUrl: env.APP_PUBLIC_URL,
	appHost: env.APP_HOST,
	appPort: env.APP_PORT,
	appSecure: env.APP_SECURE,
});
if (resolvedBaseUrl.warning) betterAuthLogger.warn(resolvedBaseUrl.warning);
const baseUrl = resolvedBaseUrl.baseUrl;

/**
 * Sync read of the session lifetime straight from the settings table. better-auth
 * snapshots its options once at construction — this module loads before the
 * settings service — so a direct table read with the shared default as fallback
 * is the only way to honor the panel value. Restart applies changes to NEW sessions.
 */
function readStoredSessionLifetimeRow(): { value: string } | undefined {
	return databaseFactory.db
		.select({ value: schema.systemSettings.value })
		.from(schema.systemSettings)
		.where(eq(schema.systemSettings.key, "auth.sessionLifetimeDays"))
		.get();
}

export function readSessionLifetimeSeconds(readRow: () => { value: string } | undefined = readStoredSessionLifetimeRow): number {
	try {
		const row = readRow();
		const days = row === undefined ? Number.NaN : Number(row.value);
		if (Number.isFinite(days) && days >= 1) return sessionLifetimeSeconds(days);
		if (row !== undefined) {
			betterAuthLogger.warn("Stored auth.sessionLifetimeDays is invalid; using the default session lifetime", { value: row.value });
		}

		return AUTH_SESSION_LIFETIME_SECONDS;
	} catch (error) {
		betterAuthLogger.warn("Could not read auth.sessionLifetimeDays at boot; using the default session lifetime until restart", { error });

		return AUTH_SESSION_LIFETIME_SECONDS;
	}
}

/**
 * Host part of a trusted-origin pattern (`http://10.*:*` → `10.*`, `*.lan` → `*.lan`), without scheme or port.
 */
const PATTERN_HOST = /^(?:[a-z]+:\/\/)?([^:/]+)/i;

/**
 * The wildcard hosts of the LAN patterns origin-trust publishes: the private IPv4 ranges and the local domain suffixes.
 * `isOriginAllowed` accepts these hosts only while `network.trustLocalNetworks` is on, so Better Auth must not list them otherwise.
 */
const LAN_PATTERN_HOST = /^(10\.\*|172\.(1[6-9]|2\d|3[01])\.\*|192\.168\.\*|\*\.(lan|local|home|home\.arpa|internal))$/;

function isLanOriginPattern(pattern: string): boolean {
	const host = PATTERN_HOST.exec(pattern)?.[1] ?? "";

	return LAN_PATTERN_HOST.test(host);
}

/**
 * The patterns Better Auth may trust for any request. A LAN pattern is dropped while LAN trust is off, unless the operator
 * named that exact pattern in the public or allowed-origin settings: an explicit entry is trusted as `isOriginAllowed` trusts it.
 * Derived from env (static) and settings (revision-bound), so memoized per settings revision — Better Auth only ever
 * spreads the returned array, never mutates it.
 */
const trustedOriginPatterns = revisionMemo((): string[] => {
	const explicit = new Set(serverConfig.network.allowedOrigins);

	return getTrustedOriginPatterns().filter(
		(pattern) => serverConfig.network.trustLocalNetworks || !isLanOriginPattern(pattern) || explicit.has(pattern),
	);
});

/**
 * Better Auth's trusted origins for a request. The request's own origin is listed when `isOriginAllowed` accepts it, so the
 * trust decision matches the CORS and WebSocket checks; the static patterns cover callback URLs, which carry no Origin of their own.
 */
export function trustedOriginsFor(request: Request | undefined): string[] {
	const patterns = trustedOriginPatterns();
	if (!request) return patterns;

	const origin = request.headers.get("origin");
	if (origin && isRequestOriginAllowed(request)) {
		return [origin, ...patterns];
	}

	return patterns;
}

export const auth = betterAuth({
	appName: serverConfig.auth.appName,
	baseURL: baseUrl,
	session: {
		expiresIn: readSessionLifetimeSeconds(),
		// `updatedAt` is the idle signal: refresh it at most once a minute while
		// the user is active, so per-user idle timeouts below an hour stay accurate.
		updateAge: 60,
		cookieCache: {
			enabled: true,
			maxAge: 5 * 60,
		},
	},
	trustedOrigins: trustedOriginsFor,
	advanced: {
		database: {
			joins: true,
		},
		// Session rows store the IP from the header that clientIpMiddleware resolved
		// through the configured proxy trust, not the client-controlled X-Forwarded-For.
		ipAddress: {
			ipAddressHeaders: [CLIENT_IP_HEADER],
		},
		useSecureCookies: serverConfig.auth.secureCookies,
		disableCSRFCheck: false,
		disableOriginCheck: false,
		defaultCookieAttributes: {
			httpOnly: true,
			secure: serverConfig.auth.secureCookies,
			sameSite: "lax",
		},
	},
	// Better Auth's HTTP rate limiter never runs: auth.api.* bypasses its router.
	// Every exposed auth route has its own Elysia routeLimit and service budget.
	database: drizzleAdapter(databaseFactory.getClient(), {
		provider: "sqlite",
		schema: {
			user: schema.users,
			session: schema.sessions,
			account: schema.accounts,
			verification: schema.verifications,
			twoFactor: schema.twoFactors,
		},
	}),
	user: {
		// Per-user session policy columns: Better Auth strips custom columns from
		// its responses unless declared, and the session resolver reads them there.
		additionalFields: {
			sessionLifetimeSeconds: { type: "number", required: false, input: false },
			sessionIdleSeconds: { type: "number", required: false, input: false },
		},
	},
	emailAndPassword: {
		enabled: serverConfig.auth.emailAndPasswordEnabled,
		password: {
			hash: hashAccountPassword,
			verify: verifyAccountPassword,
		},
	},
	hooks: {
		before: createAuthMiddleware((ctx) => {
			let hookResult: { context: { body: Record<string, unknown> } } | undefined;
			if (ctx.path === "/change-password" && isRecord(ctx.body)) {
				// A changed password must invalidate every other device — a stolen
				// session would otherwise survive the very action meant to lock it out,
				// so the client-side opt-in flag is forced on server-side.
				hookResult = { context: { body: { ...ctx.body, revokeOtherSessions: true } } };
			}

			return Promise.resolve(hookResult);
		}),
	},
	databaseHooks: {
		user: {
			create: {
				after: async (user) => {
					await authUserCreated().onUserCreated(user);
				},
			},
		},
		session: {
			create: {
				// Before the row is written: a refusal from the login hook leaves no session behind.
				before: async (session, context) => {
					await authSession().onSessionCreating({
						userId: session.userId,
						path: context?.path,
						headers: context?.headers ?? context?.request?.headers,
					});
				},
				after: async (session, context) => {
					await authSession().onSessionCreated({
						userId: session.userId,
						path: context?.path,
						headers: context?.headers ?? context?.request?.headers,
						sessionId: session.id,
						ipAddress: session.ipAddress,
						userAgent: session.userAgent,
					});
				},
			},
		},
	},
	plugins: [
		admin({
			defaultRole: "user",
			adminRoles: ["admin"],
		}),
		twoFactor({
			issuer: serverConfig.auth.appName,
			// Backup codes get their own sealing key and field context instead of
			// better-auth's default reuse of the raw auth secret.
			backupCodeOptions: {
				storeBackupCodes: { encrypt: sealBackupCodes, decrypt: openBackupCodes },
			},
		}),
		openAPI(),
		// After two-factor: its after-hook discards the challenge's temporary
		// session (and resets `newSession`) before this observer reads it.
		loginObserverPlugin,
	],
});
