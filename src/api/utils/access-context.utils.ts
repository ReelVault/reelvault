import type { PluginAccessContext } from "@reelvault/sdk/plugin";
import { assertSessionAccess } from "@/modules/streaming/sessions/session-access.guard";
import { assertActiveStreamAccess } from "@/modules/streaming/sessions/stream-access.guard";
import { type ResolvedProfilePolicy, resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";

/** How many access checks run at once. The check asks the plugin policy, so it is I/O bound. */
const ACCESS_CHECK_CONCURRENCY = 16;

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
 * Route guard for many media files. The checks are independent, so they run
 * with a bounded concurrency instead of one after another — a bulk request
 * carries up to 500 ids. The refusal that is reported is the first one in the
 * order the ids were given, so the answer does not depend on how the checks
 * interleaved.
 */
export async function assertRouteMediaAccessMany(context: RouteAccessContext, mediaFileIds: Iterable<string>): Promise<void> {
	const ids = [...new Set(mediaFileIds)];
	const failures = new Map<string, unknown>();

	await mapConcurrent(ids, ACCESS_CHECK_CONCURRENCY, async (mediaFileId) => {
		try {
			await assertRouteMediaAccess(context, mediaFileId);
		} catch (error) {
			failures.set(mediaFileId, error);
		}
	});

	for (const mediaFileId of ids) {
		const failure = failures.get(mediaFileId);
		if (failure === undefined) continue;
		throw failure instanceof Error
			? failure
			: new DomainError("forbidden", "Media access denied", {
					code: "media.access_denied",
					params: { mediaFileId },
					cause: failure,
				});
	}
}

/**
 * Route media-access checker for one bulk request: the profile policy is resolved
 * on the first check and reused for the rest of the request, while the rating and
 * plugin decisions still run per media file. A failed resolution is not held, so
 * the next check retries it exactly as a fresh resolution would.
 */
export function createRouteMediaAccessChecker(
	context: RouteAccessContext,
	resource: PluginAccessContext["resource"] = "stream",
): (mediaFileId: string) => Promise<void> {
	let policyPromise: Promise<ResolvedProfilePolicy> | undefined;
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
		assertActiveStreamAccess({ userId: context.user?.id, profileId: context.profile?.id, mediaFileId, resource, resolvePolicy });
}

/** Route guard for a playback session: ownership plus the plugin stream-access policy. */
export async function assertRouteSessionAccess(context: RouteAccessContext, sessionId: string): Promise<void> {
	await assertSessionAccess(sessionId, context.user?.id, context.profile?.id);
}
