import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import { betterAuth } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { admin, openAPI, twoFactor } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import { AUTH_SESSION_LIFETIME_SECONDS, sessionLifetimeSeconds } from "@/config/definitions/system.definitions";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { authSession, authUserCreated } from "@/integrations/better-auth/better-auth.ports";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { CLIENT_IP_HEADER } from "@/utils/client-ip.utils";
import { normalizeHttpUrl } from "@/utils/http.utils";
import { getTrustedOriginPatterns, isOriginAllowed } from "@/utils/origin-trust.utils";
import { isRecord } from "@/utils/type.utils";

const publicUrl = env.APP_PUBLIC_URL ? normalizeHttpUrl(env.APP_PUBLIC_URL).toString() : undefined;
const baseUrl = publicUrl ?? `http://localhost:${env.APP_PORT}`;

/**
 * Sync read of the session lifetime straight from the settings table. better-auth
 * snapshots its options once at construction — this module loads before the
 * settings service — so a direct table read with the shared default as fallback
 * is the only way to honor the panel value. Restart applies changes to NEW sessions.
 */
function readSessionLifetimeSeconds(): number {
	try {
		const row = databaseFactory.db
			.select({ value: schema.systemSettings.value })
			.from(schema.systemSettings)
			.where(eq(schema.systemSettings.key, "auth.sessionLifetimeDays"))
			.get();
		const days = row === undefined ? Number.NaN : Number(row.value);

		return Number.isFinite(days) && days >= 1 ? sessionLifetimeSeconds(days) : AUTH_SESSION_LIFETIME_SECONDS;
	} catch {
		return AUTH_SESSION_LIFETIME_SECONDS;
	}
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
	trustedOrigins: (request) => {
		const patterns = getTrustedOriginPatterns();
		if (!request) return patterns;

		const origin = request.headers.get("origin");
		if (origin && isOriginAllowed(origin, undefined, request.url)) {
			return [origin, ...patterns];
		}

		return patterns;
	},
	advanced: {
		database: {
			joins: true,
		},
		// Better Auth's own limiter (sign-in 5/min etc.) defaults to the first
		// X-Forwarded-For hop, which the client controls — read only the IP that
		// clientIpMiddleware resolved through the configured proxy trust.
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
	rateLimit: {
		enabled: serverConfig.auth.rateLimit.enabled,
		window: serverConfig.auth.rateLimit.windowSeconds,
		max: serverConfig.auth.rateLimit.max,
		customRules: {
			"/sign-in/email": {
				window: serverConfig.auth.rateLimit.emailSignIn.windowSeconds,
				max: serverConfig.auth.rateLimit.emailSignIn.max,
			},
			"/sign-up/email": {
				window: serverConfig.auth.rateLimit.emailSignUp.windowSeconds,
				max: serverConfig.auth.rateLimit.emailSignUp.max,
			},
		},
	},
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
	emailAndPassword: {
		enabled: serverConfig.auth.emailAndPasswordEnabled,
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
		}),
		openAPI(),
	],
});
