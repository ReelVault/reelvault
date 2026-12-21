import type { User } from "@reelvault/sdk/common";
import { Elysia } from "elysia";

import { isPublicGetRequest } from "@/api/utils/route-classification.utils";
import { recordSecurityEvent } from "@/services/admin/audit/security-audit.utils";
import { type ResolvedSession, sessionResolver } from "@/services/auth/sessions/session-resolver.service";
import { resolvePolicyById } from "@/services/users/profiles/profile-policy.service";
import { assertViewerProfileKnown } from "@/services/users/ratings/content-rating.service";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";
import { updateLogContextIdentity } from "@/utils/logging/log-context.utils";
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
	updateLogContextIdentity({ userId: resolved.user?.id, profileId: resolved.profile?.id });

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

// The derive is global, so without the public-GET early-out (isPublicGetRequest)
// every poster/backdrop request paid full session verification + profile lookup
// — a catalog grid loads dozens of images per view, each carrying the session cookie.
export const authMiddleware = new Elysia({ name: "AuthMiddleware" })
	// The origin checks run before Elysia parses and validates the body (onRequest is the
	// first hook): a cross-origin credential-bearing request must be refused for its origin,
	// never answered with a body-validation error. The derive below resolves credentials for
	// the routes; it no longer repeats these checks.
	.onRequest(({ request }) => {
		if (request.headers.get("x-api-key")?.startsWith("rv_")) {
			assertPresentOriginAllowed(request);

			return;
		}

		if (request.headers.has("cookie")) assertAuthRequestOrigin(request);
	})
	.derive(
		{ as: "global" },
		// The context is spelled as a mapped type: Elysia's `derive` needs an index
		// signature, which an interface does not carry, and the middleware must not
		// repeat the shape the session resolver owns.
		async ({ request }): Promise<{ [K in keyof ResolvedSession]: ResolvedSession[K] }> => {
			if (isPublicGetRequest(request)) {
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
				const cookies = extractAuthCookiesForRequest(request);
				return rememberResolvedSession(request, await sessionResolver.fromApiKey(request, apiKeyHeader, cookies.currentProfileId));
			}

			// One cookie scan: the pre-gate rules out headers the credential regex cannot
			// match, and an extracted session token settles the rest without a second scan;
			// only a pre-gate hit with no token falls back to the regex.
			const headerCredential = Boolean(request.headers.get("authorization")) || Boolean(apiKeyHeader);
			const cookieHeader = request.headers.get("cookie");
			if (!(headerCredential || sessionResolver.mightCarryCookieCredentials(cookieHeader))) {
				return rememberResolvedSession(request, sessionResolver.anonymous());
			}

			// The cookie origin check already ran in onRequest, before the body was parsed.
			const cookies = extractAuthCookiesForRequest(request);
			if (!headerCredential && cookies.sessionToken === undefined && !sessionResolver.hasCookieCredentials(cookieHeader)) {
				return rememberResolvedSession(request, sessionResolver.anonymous());
			}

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
			async beforeHandle({ user, profile, profileLocked, apiKey, request }) {
				if (!required) return;

				try {
					requireAdmin(user, apiKey);
					await requireUnlockedAdminProfile(profile, profileLocked);
				} catch (error) {
					// An authenticated caller refused admin access leaves a security trail;
					// an anonymous 401 probe does not (it would let anyone flood the audit log).
					if (user && error instanceof DomainError) {
						recordSecurityEvent(logger, {
							action: "create",
							resourceType: "auth.admin_access",
							resourceId: user.id,
							after: { outcome: "denied", code: error.code },
							context: { actorUserId: user.id, headers: request.headers },
						});
					}
					throw error;
				}
			},
		}),
		/** A profile is required unless every profile of the account is open, so a restricted profile cannot be skipped by omitting it. */
		profileUnlessOpenAccount: (enabled: boolean) => ({
			async beforeHandle({ user, profile, profileLocked }) {
				if (!enabled) return;

				requireUser(user);
				// 1.6 and 1.7 both answer a locked selected profile on a profile-scoped
				// route as profile required (401); only admin routes use profile_locked.
				if (profileLocked === true) {
					throw new DomainError("unauthorized", "Active profile required", { code: "auth.profile_required" });
				}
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
 * to the public result instead of refusing it. A selected profile whose PIN
 * proof is missing is locked too, never "no profile".
 */
export async function isUnlockedAdminProfile(profile: { policyId: string | null } | null, profileLocked?: boolean): Promise<boolean> {
	if (profileLocked === true) return false;
	if (!profile?.policyId) return true;

	return !(await resolvePolicyById(profile.policyId)).lockSwitching;
}

/**
 * A profile held by a switch-locking policy keeps no admin powers on an admin
 * account: otherwise it could open the admin panel and lift its own policy.
 */
export async function requireUnlockedAdminProfile(profile: { policyId: string | null } | null, profileLocked?: boolean): Promise<void> {
	if (profileLocked === true) {
		throw new DomainError("forbidden", "Profile is locked", { code: "auth.profile_locked" });
	}
	if (await isUnlockedAdminProfile(profile)) return;

	throw new DomainError("forbidden", "This profile's policy does not allow admin access", { code: "auth.admin_profile_restricted" });
}

/** Whether a caller whose profile policy is already resolved may receive admin-only data fragments. */
export function adminFragments(
	user: { role: string } | null | undefined,
	apiKey: { scope: string } | null | undefined,
	policy: { lockSwitching: boolean },
): boolean {
	return user?.role === "admin" && apiKey?.scope !== "read_only" && !policy.lockSwitching;
}

/** Whether the caller may receive admin-only data fragments: admin role, writable key, unlocked profile. */
export async function isAdminFragmentCaller(
	user: { role: string } | null | undefined,
	profile: { policyId: string | null } | null | undefined,
	profileLocked: boolean | undefined,
	apiKey?: ResolvedSession["apiKey"],
): Promise<boolean> {
	if (user?.role !== "admin" || apiKey?.scope === "read_only") return false;

	return await isUnlockedAdminProfile(profile ?? null, profileLocked);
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

/**
 * Whether the verdict already resolved for `request` passes exactly the admin shell's checks
 * (`requireAdmin`, then the unlocked-profile rule), without dispatching `/admin/system` to ask.
 * Fail-closed: a missing verdict, a refusal, or a check that throws all answer `false`, so the
 * caller keeps the dispatch and its byte-exact refusal envelope.
 */
export async function peekAllowsAdminAccess(request: Request): Promise<boolean> {
	const resolved = peekResolvedSession(request);
	if (!resolved) return false;
	try {
		requireAdmin(resolved.user, resolved.apiKey);
		return await isUnlockedAdminProfile(resolved.profile, resolved.profileLocked);
	} catch {
		return false;
	}
}
