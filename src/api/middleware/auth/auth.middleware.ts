import type { User } from "@reelvault/sdk/common";
import { Elysia } from "elysia";
import {
	isHealthSummaryPath,
	isImageAssetPath,
	isPluginUiManifestPath,
	isPluginUiPath,
	isPublicHealthSummaryPath,
	isPublicV1GetPath,
	isWebAssetPath,
} from "@/api/utils/route-classification.utils";
import { type ResolvedSession, sessionResolver } from "@/services/auth/sessions/session-resolver.service";
import { resolvePolicyById } from "@/services/users/profiles/profile-policy.service";
import { assertViewerProfileKnown } from "@/services/users/ratings/content-rating.service";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";
import { getNormalizedPathname, getSearchParams } from "@/utils/http/http.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { extractAuthCookiesForRequest } from "./auth-cookies.utils";
import { assertAuthRequestOrigin, assertPresentOriginAllowed } from "./auth-origin.guard";

const logger = createLogger("AuthMiddleware");

/**
 * Verdicts resolved for a request, so the 1.6 compat layer can hand the outer verdict to its
 * inner dispatch instead of resolving the same credentials twice. Keyed by the Request object
 * itself: only server code that held that object can mark a target, so a client cannot forge a
 * reuse. Public GETs are never stored — their anonymous verdict skips the credential checks, so
 * it must never stand in for a resolved one.
 */
const resolvedSessions = new WeakMap<Request, ResolvedSession>();
const compatDispatchSessions = new WeakMap<Request, ResolvedSession>();

function rememberResolvedSession(request: Request, resolved: ResolvedSession): ResolvedSession {
	resolvedSessions.set(request, resolved);

	return resolved;
}

/**
 * The verdict the derive already resolved for `request`, without resolving again. Only server
 * code holding that Request object can peek, so a client cannot forge a verdict, and public
 * GETs are never stored, so peeking one misses. Callers that need the `/me` answer itself
 * (its error envelope, its policy resolution) must still dispatch; this only hands over the
 * same user/profile objects `/me` would serialize.
 */
export function peekResolvedSession(request: Request): ResolvedSession | undefined {
	return resolvedSessions.get(request);
}

/** Marks `target` to reuse the session `source` resolved to. The method must stay the same: the origin and read-only-key checks before resolution are method-sensitive. */
export function markCompatSessionReuse(source: Request, target: Request): void {
	if (source.method !== target.method) return;

	const resolved = resolvedSessions.get(source);
	if (resolved) compatDispatchSessions.set(target, resolved);
}

/**
 * GET prefixes that are public by design (rate limiter exempts them too).
 * The derive is global, so without this early-out every poster/backdrop request
 * paid full session verification + profile lookup — a catalog grid loads
 * dozens of images per view, each carrying the session cookie.
 */
function isPublicGet(request: Request): boolean {
	if (request.method !== "GET") return false;

	const path = getNormalizedPathname(request);
	if (isImageAssetPath(path)) return true;

	// Health probes, first-run state and capability flags are the same for
	// everyone. Skipping session verification keeps orchestrator probes cheap.
	if (isPublicV1GetPath(path)) return true;

	// `?fresh=` triggers admin-only I/O probes; only the cached health summary
	// is public. Parse the URL here, on the rare health path, not per request.
	if (isHealthSummaryPath(path) && isPublicHealthSummaryPath(path, getSearchParams(request.url).has("fresh"))) {
		return true;
	}

	// The SPA's own asset bundle: a page load pulls dozens of hashed chunks,
	// and they carry no user data — the session lookup they would trigger is
	// pure overhead on every one of them.
	if (isWebAssetPath(path)) return true;

	// Plugin UI assets are static bundle files (secret-free) imported cross-origin
	// as ESM modules — browsers omit credentials on those requests. The manifest
	// stays authenticated (it is role-filtered), as do plugin API routes.
	return isPluginUiPath(path) && !isPluginUiManifestPath(path);
}

export const authMiddleware = new Elysia({ name: "AuthMiddleware" })
	.derive(
		{ as: "global" },
		// The context is spelled as a mapped type: Elysia's `derive` needs an index
		// signature, which an interface does not carry, and the middleware must not
		// repeat the shape the session resolver owns.
		async ({ request }): Promise<{ [K in keyof ResolvedSession]: ResolvedSession[K] }> => {
			if (isPublicGet(request)) {
				return sessionResolver.anonymous();
			}

			// A compat dispatch target reuses the verdict the outer derive already resolved for the
			// same credentials (marked server-side by object identity only); its own public check
			// above still wins for targets that are public in their inner spelling.
			const reused = compatDispatchSessions.get(request);
			if (reused) {
				compatDispatchSessions.delete(request);

				return reused;
			}

			// Machine integration keys short-circuit before better-auth: the key is
			// its own credential and the principal is the admin who created it.
			const apiKeyHeader = request.headers.get("x-api-key");
			if (apiKeyHeader?.startsWith("rv_")) {
				assertPresentOriginAllowed(request);

				const cookies = extractAuthCookiesForRequest(request);
				return rememberResolvedSession(
					request,
					await sessionResolver.fromApiKey(request, apiKeyHeader, cookies.currentProfileId, cookies.profileUnlock),
				);
			}

			if (!sessionResolver.hasCredentials(request.headers)) {
				return rememberResolvedSession(request, sessionResolver.anonymous());
			}

			// A browser attaches the session cookie to every same-site request, and SameSite does not
			// separate sibling subdomains: a state-changing request from an untrusted origin is refused
			// here, not only on the auth routes.
			if (request.headers.has("cookie")) assertAuthRequestOrigin(request);

			const cookies = extractAuthCookiesForRequest(request);
			return rememberResolvedSession(
				request,
				await sessionResolver.fromSessionCookie(request, cookies.currentProfileId, cookies.profileUnlock, cookies.sessionToken),
			);
		},
	)

	.macro({
		auth: (required: boolean) => ({
			beforeHandle({ user }) {
				if (required) requireUser(user);
			},
		}),
		adminOnly: (required: boolean) => ({
			async beforeHandle({ user, profile, apiKey }) {
				if (!required) return;

				requireAdmin(user, apiKey);
				await requireUnlockedAdminProfile(profile);
			},
		}),
		/** A profile is required unless every profile of the account is open, so a restricted profile cannot be skipped by omitting it. */
		profileUnlessOpenAccount: (enabled: boolean) => ({
			async beforeHandle({ user, profile }) {
				if (!enabled) return;

				requireUser(user);
				await assertViewerProfileKnown(user.id, profile?.id);
			},
		}),
		profileRequired: (required: boolean) => ({
			beforeHandle({ user, profile }) {
				if (!required) return;

				requireUser(user);
				assertProfileId(profile?.id);
			},
		}),
	});

export function requireUser(user: User | null): asserts user is User {
	if (!user) {
		logger.debug("Session expired or invalid");
		throw new DomainError("unauthorized", "Session expired or invalid", { code: "auth.session_invalid" });
	}
}

/**
 * Whether the profile's policy allows admin powers. The non-throwing twin of
 * `requireUnlockedAdminProfile`, for surfaces that downgrade a locked profile
 * to the public result instead of refusing it.
 */
export async function isUnlockedAdminProfile(profile: { policyId: string | null } | null): Promise<boolean> {
	if (!profile?.policyId) return true;

	return !(await resolvePolicyById(profile.policyId)).lockSwitching;
}

/**
 * A profile held by a switch-locking policy keeps no admin powers on an admin
 * account: otherwise it could open the admin panel and lift its own policy.
 */
export async function requireUnlockedAdminProfile(profile: { policyId: string | null } | null): Promise<void> {
	if (await isUnlockedAdminProfile(profile)) return;

	throw new DomainError("forbidden", "This profile's policy does not allow admin access", { code: "auth.admin_profile_restricted" });
}

/**
 * Narrows the derived user for handler bodies after the `adminOnly` macro guard.
 * A read-only API key never acts as an administrator, on GETs included: the
 * session resolver only refuses its writes, so this guard refuses its admin reads.
 */
export function requireAdmin(user: User | null, apiKey?: ResolvedSession["apiKey"]): asserts user is User {
	requireUser(user);
	if (apiKey?.scope === "read_only") {
		throw new DomainError("forbidden", "This API key is read-only", { code: "api_key.read_only" });
	}
	if (user.role !== "admin") {
		logger.debug("Admin access required");
		throw new DomainError("forbidden", "Admin access required", { code: "auth.admin_required" });
	}
}
