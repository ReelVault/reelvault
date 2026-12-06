import type { User } from "@reelvault/sdk/common";
import { Elysia } from "elysia";
import { assertAuthRequestOrigin, assertPresentOriginAllowed } from "@/api/middleware/auth-origin.guard";
import {
	isHealthSummaryPath,
	isImageAssetPath,
	isPluginUiManifestPath,
	isPluginUiPath,
	isPublicHealthSummaryPath,
	isPublicV1GetPath,
	isWebAssetPath,
} from "@/api/utils/route-classification.utils";
import { type ResolvedSession, sessionResolver } from "@/services/auth/session-resolver.service";
import { assertViewerProfileKnown } from "@/services/users/content-rating.service";
import { resolvePolicyById } from "@/services/users/profile-policy.service";
import { assertProfileId, DomainError } from "@/utils/domain.errors";
import { getNormalizedPathname } from "@/utils/http.utils";
import { createLogger } from "@/utils/logger.utils";

const logger = createLogger("AuthMiddleware");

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
	if (isHealthSummaryPath(path) && isPublicHealthSummaryPath(path, new URL(request.url).searchParams.has("fresh"))) {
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
		async ({ request, cookie: { current_profile_id, profile_unlock } }): Promise<{ [K in keyof ResolvedSession]: ResolvedSession[K] }> => {
			if (isPublicGet(request)) {
				return sessionResolver.anonymous();
			}

			// Machine integration keys short-circuit before better-auth: the key is
			// its own credential and the principal is the admin who created it.
			const apiKeyHeader = request.headers.get("x-api-key");
			if (apiKeyHeader?.startsWith("rv_")) {
				assertPresentOriginAllowed(request);

				return await sessionResolver.fromApiKey(request, apiKeyHeader, current_profile_id?.value, profile_unlock?.value);
			}

			if (!sessionResolver.hasCredentials(request.headers)) {
				return sessionResolver.anonymous();
			}

			// A browser attaches the session cookie to every same-site request, and SameSite does not
			// separate sibling subdomains: a state-changing request from an untrusted origin is refused
			// here, not only on the auth routes.
			if (request.headers.has("cookie")) assertAuthRequestOrigin(request);

			return await sessionResolver.fromSessionCookie(request, current_profile_id?.value, profile_unlock?.value);
		},
	)

	.macro({
		auth: (required: boolean) => ({
			beforeHandle({ user }) {
				if (required) requireUser(user);
			},
		}),
		adminOnly: (required: boolean) => ({
			async beforeHandle({ user, profile }) {
				if (!required) return;

				requireAdmin(user);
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
 * A profile held by a switch-locking policy keeps no admin powers on an admin
 * account: otherwise it could open the admin panel and lift its own policy.
 */
export async function requireUnlockedAdminProfile(profile: { policyId: string | null } | null): Promise<void> {
	if (!profile?.policyId) return;
	if (!(await resolvePolicyById(profile.policyId)).lockSwitching) return;

	throw new DomainError("forbidden", "This profile's policy does not allow admin access", { code: "auth.admin_profile_restricted" });
}

/** Narrows the derived user for handler bodies after the `adminOnly` macro guard. */
export function requireAdmin(user: User | null): asserts user is User {
	requireUser(user);
	if (user.role !== "admin") {
		logger.debug("Admin access required");
		throw new DomainError("forbidden", "Admin access required", { code: "auth.admin_required" });
	}
}
