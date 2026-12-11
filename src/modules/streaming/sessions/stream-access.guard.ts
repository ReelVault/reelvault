import type { PluginAccessContext } from "@reelvault/sdk/plugin";
import type { SessionAccessInfo } from "@/modules/streaming/runtime/session-state/session.store";
import { type ResolvedProfilePolicy, resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { assertMediaFileAllowedForProfile } from "@/services/users/ratings/content-rating.service";
import { pluginAccessBus } from "@/system/extensions/plugin.access";
import { DomainError } from "@/utils/errors/domain.errors";

type MediaAccessResource = PluginAccessContext["resource"];

/** The core reads the policy from the database; a caller may only narrow the seam, never supply a hint. */
type PolicyResolver = (
	profileId: string,
) => Promise<Pick<ResolvedProfilePolicy, "blockPlayback" | "blockDownloads" | "allowedRatings" | "includeUnrated">>;

type StreamAccessChecker = (input: {
	userId: string;
	profileId: string;
	mediaFileId: string;
	resource: MediaAccessResource;
}) => Promise<{ code: string; message: string } | null | undefined>;

/** The action each resource is checked for; the SDK pairs `stream` with `play`, `download` with `download` and `subtitle` with `read`. */
const ACCESS_ACTION_BY_RESOURCE: Record<MediaAccessResource, PluginAccessContext["action"]> = {
	stream: "play",
	download: "download",
	subtitle: "read",
};

function defaultStreamAccessCheck(input: {
	userId: string;
	profileId: string;
	mediaFileId: string;
	resource: MediaAccessResource;
}): Promise<{ code: string; message: string } | null | undefined> {
	return pluginAccessBus.check({
		userId: input.userId,
		profileId: input.profileId,
		resource: input.resource,
		action: ACCESS_ACTION_BY_RESOURCE[input.resource],
		mediaFileId: input.mediaFileId,
	});
}

export async function assertActiveStreamAccess({
	userId,
	profileId,
	mediaFileId,
	resource = "stream",
	check = defaultStreamAccessCheck,
	resolvePolicy = resolveProfilePolicy,
}: {
	userId?: string | undefined;
	profileId?: string | undefined;
	mediaFileId: string;
	resource?: MediaAccessResource | undefined;
	check?: StreamAccessChecker | undefined;
	resolvePolicy?: PolicyResolver | undefined;
}): Promise<void> {
	if (!userId) throw new DomainError("unauthorized", "Session expired or invalid", { code: "stream.session_expired" });

	if (!profileId) throw new DomainError("unauthorized", "An active profile is required to stream media", { code: "auth.profile_required" });

	// The core decision comes first: a plugin is optional, so it must never be
	// the only thing standing between a blocked profile and its media.
	const policy = await resolvePolicy(profileId);
	if (policy.blockPlayback)
		throw new DomainError("forbidden", "Playback is not available for this profile", { code: "profile.playback_blocked" });
	if (resource === "download" && policy.blockDownloads)
		throw new DomainError("forbidden", "Downloads are not available for this profile", { code: "profile.downloads_blocked" });

	// The rating ceiling hides titles from lists; the same ceiling must stop a file id taken from elsewhere.
	// awaits: sequential — the core decision comes before the optional plugin is asked
	await assertMediaFileAllowedForProfile(profileId, mediaFileId, policy);

	const decision = await check({ userId, profileId, mediaFileId, resource });
	if (decision) {
		// Surface the structured denial code so clients can translate it (docs:
		// access-control), with the human message as the error text.
		throw new DomainError("forbidden", decision.message, { code: decision.code });
	}
}

/**
 * Any admin-issued termination reason (`admin.terminated`, `admin-stop`, …) is
 * a deliberate kill. Every guard must agree on that, otherwise a session killed
 * with a loose reason can be recreated moments later.
 */
export function isAdminTerminationReason(reason: string): boolean {
	return reason.startsWith("admin");
}

export function resolveSessionAccess(
	sessionId: string,
	getSessionAccess: (id: string) => SessionAccessInfo | undefined,
	getTerminatedSession: (id: string) => { reason: string } | undefined,
): SessionAccessInfo {
	const session = getSessionAccess(sessionId);
	if (!session) {
		const terminated = getTerminatedSession(sessionId);
		// A deliberate admin kill gets a distinct code so the client can show the
		// terminated UI instead of silently reconnecting.
		if (terminated && isAdminTerminationReason(terminated.reason)) {
			throw new DomainError("forbidden", "Playback session was terminated", { code: "stream.session_terminated" });
		}

		// A session released by inactivity or a client release must NOT look alive:
		// returning its terminated access let heartbeat answer `state:"active"` for
		// up to 5 minutes, defeating the client's recovery path. A 404 is correct.
		throw new DomainError("not_found", `Playback session not found: ${sessionId}`, { code: "stream.session_not_found" });
	}

	return session;
}

export function assertSessionOwnership(session: SessionAccessInfo, profileId?: string): void {
	if (session.profileId !== profileId)
		throw new DomainError("forbidden", "Playback session belongs to another profile", { code: "stream.session_not_owned" });
}
