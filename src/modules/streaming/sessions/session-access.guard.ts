import type { SessionAccessInfo } from "@/modules/streaming/runtime/session-state/session.store";
import { MemoryCache } from "@/utils/cache/memory.cache";

import { sessionLifecycleService } from "./session-lifecycle.service";
import { assertActiveStreamAccess, assertSessionOwnership, resolveSessionAccess } from "./stream-access.guard";

/**
 * Resolves a live session and asserts it belongs to the active profile. This is
 * the light gate used where the plugin stream-access policy is not required.
 */
export function assertSessionOwnershipById(sessionId: string, profileId?: string): SessionAccessInfo {
	const session = resolveSessionAccess(
		sessionId,
		(id) => sessionLifecycleService.getSessionAccess(id),
		(id) => sessionLifecycleService.getTerminatedSession(id),
	);
	assertSessionOwnership(session, profileId);

	return session;
}

/** Full HTTP gate: session ownership plus the plugin stream-access policy. */
export async function assertSessionAccess(sessionId: string, userId?: string, profileId?: string): Promise<SessionAccessInfo> {
	const session = assertSessionOwnershipById(sessionId, profileId);
	await assertActiveStreamAccess({ userId, profileId, mediaFileId: session.mediaFileId });

	return session;
}

/** A segment is fetched every few seconds; a block or a plugin denial must stop the stream within this window. */
const SEGMENT_ACCESS_RECHECK_MS = 5000;
const SEGMENT_ACCESS_CACHE_MAX_ENTRIES = 1000;
const segmentAccessChecks = new MemoryCache<true>({
	ttlMs: SEGMENT_ACCESS_RECHECK_MS,
	maxSize: SEGMENT_ACCESS_CACHE_MAX_ENTRIES,
	name: "segment-access-checks",
});

/**
 * Segment gate: the playlist already asks the stream-access policy, so a segment asks it again at most every few seconds.
 * Without it a session started before a profile block or a stricter rating ceiling kept streaming, each segment renewing it.
 * A refusal is never remembered, so the next segment is refused too.
 */
export async function assertSegmentAccess(session: SessionAccessInfo, sessionId: string, userId: string | undefined): Promise<void> {
	const cacheKey = `${sessionId}|${session.profileId}`;
	// The cache holds only `true` (a refusal throws and is never stored), so any hit is an allow.
	if (segmentAccessChecks.get(cacheKey) !== null) return;
	await segmentAccessChecks.getOrSet(cacheKey, async () => {
		await assertActiveStreamAccess({ userId, profileId: session.profileId, mediaFileId: session.mediaFileId });

		return true;
	});
}
