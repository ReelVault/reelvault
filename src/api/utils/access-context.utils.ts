import type { PluginAccessContext } from "@reelvault/sdk/plugin";

import { assertSessionAccess, assertSessionOwnershipById } from "@/modules/streaming/sessions/session-access.guard";
import { assertActiveStreamAccess, assertActiveStreamAccessMany } from "@/modules/streaming/sessions/stream-access.guard";
import { type ResolvedProfilePolicy, resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";

interface RouteAccessContext {
	user?: { id: string } | null | undefined;
	profile?: { id: string } | null | undefined;
}

/** The active profile id for a `profileRequired` route; the guard already rejected a missing profile. */
export function requireProfileId(profile: { id: string } | null | undefined): string {
	const profileId = profile?.id;
	assertProfileId(profileId);

	return profileId;
}

/** The signed-in user of an `auth: true` route; the guard already rejected a missing session. */
export function requireUser<TUser extends { id: string }>(user: TUser | null | undefined): TUser {
	if (!user) throw new DomainError("unauthorized", "Authentication required", { code: "auth.session_invalid" });

	return user;
}

/** Route guard for a media file: pulls the actor ids from the request context once. */
export async function assertRouteMediaAccess(
	context: RouteAccessContext,
	mediaFileId: string,
	resource: PluginAccessContext["resource"] = "stream",
): Promise<void> {
	await assertActiveStreamAccess({ userId: context.user?.id, profileId: context.profile?.id, mediaFileId, resource });
}

/**
 * Route guard for many media files: one batched access check for the whole
 * list (see {@link assertActiveStreamAccessMany}). The refusal that is
 * reported is the first one in the order the ids were given.
 */
export async function assertRouteMediaAccessMany(context: RouteAccessContext, mediaFileIds: Iterable<string>): Promise<void> {
	await assertActiveStreamAccessMany({ userId: context.user?.id, profileId: context.profile?.id, mediaFileIds });
}

/**
 * Route media-access checker for one bulk request: the profile policy is resolved
 * on the first check and reused for the rest of the request, and each title's
 * rating verdict is reused for the files that share it (season episodes). The
 * identity lookup and plugin decisions still run per media file. A failed policy
 * resolution is not held, so the next check retries it exactly as a fresh
 * resolution would.
 */
export function createRouteMediaAccessChecker(
	context: RouteAccessContext,
	resource: PluginAccessContext["resource"] = "stream",
): (mediaFileId: string) => Promise<void> {
	let policyPromise: Promise<ResolvedProfilePolicy> | undefined;
	const titleVerdicts = new Map<string, boolean>();
	const resolvePolicy = async (profileId: string) => {
		policyPromise ??= resolveProfilePolicy(profileId);
		try {
			return await policyPromise;
		} catch (error) {
			policyPromise = undefined;
			throw error;
		}
	};

	return (mediaFileId) =>
		assertActiveStreamAccess({
			userId: context.user?.id,
			profileId: context.profile?.id,
			mediaFileId,
			resource,
			resolvePolicy,
			titleVerdicts,
		});
}

/**
 * A session of another profile (or an admin-terminated one) must not be
 * distinguishable from a missing session on an HTTP route, so every playback
 * route reports the same 404/stream.session_not_found answer as the GET read.
 */
function rethrowSessionNotFound(error: unknown, sessionId: string): never {
	if (error instanceof DomainError && (error.code === "stream.session_not_owned" || error.code === "stream.session_terminated")) {
		throw new DomainError("not_found", `Playback session not found: ${sessionId}`, {
			code: "stream.session_not_found",
			cause: error,
		});
	}

	throw error;
}

/** Route guard for a playback session: ownership plus the plugin stream-access policy. */
export async function assertRouteSessionAccess(context: RouteAccessContext, sessionId: string) {
	try {
		return await assertSessionAccess(sessionId, context.user?.id, context.profile?.id);
	} catch (error) {
		rethrowSessionNotFound(error, sessionId);
	}
}

/** Ownership-only route guard for hot paths (HLS segments) with the same uniform 404 mapping. */
export function assertRouteSessionOwnership(sessionId: string, profileId?: string) {
	try {
		return assertSessionOwnershipById(sessionId, profileId);
	} catch (error) {
		rethrowSessionNotFound(error, sessionId);
	}
}
