import { MemoryCache } from "@/utils/cache/memory.cache";

// Clients poll unread-count on an interval; a short TTL absorbs the poll storm
// and every mutation invalidates eagerly, so badge updates stay immediate.
const UNREAD_COUNT_CACHE_TTL_MS = 5_000;
const UNREAD_COUNT_CACHE_MAX = 2_000;

export const unreadCountCache = new MemoryCache<number>({
	ttlMs: UNREAD_COUNT_CACHE_TTL_MS,
	maxSize: UNREAD_COUNT_CACHE_MAX,
	name: "notifications.unreadCount",
});

export function unreadCountKey(userId: string, profileId?: string): string {
	return profileId ? `${userId}:${profileId}` : userId;
}
