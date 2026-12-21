import { MemoryCache } from "@/utils/cache/memory.cache";

import type { auth } from "./better-auth.config";

/**
 * Very short session-verification cache. `auth.api.getSession` runs two
 * synchronous SQLite reads and the auth derive is global — every HLS segment and
 * catalog request paid it. 5 s bounds revocation lag to a fraction of the old
 * 5-minute cookie cache while removing the per-segment DB hit.
 *
 * Lives in the better-auth integration layer (not middleware) so application
 * services can invalidate it through the adapter without importing Elysia.
 */
const SESSION_CACHE_TTL_MS = 5_000;

export type SessionResult = Awaited<ReturnType<typeof auth.api.getSession>>;

const sessionCache = new MemoryCache<SessionResult>({ ttlMs: SESSION_CACHE_TTL_MS, maxSize: 2000, name: "auth-session" });

export function getOrSetSession(token: string, loader: () => Promise<SessionResult>): SessionResult | Promise<SessionResult> {
	// Warm hit (a cached missing session is `null`, not `undefined`): return it
	// without allocating the promise `getOrSet` would.
	const cached = sessionCache.peek(token);
	if (cached !== undefined) return cached;

	return sessionCache.getOrSet(token, loader);
}

/** Drops every cached session verification. Called on auth mutations (and by tests). */
export function invalidateSessionCache(): void {
	sessionCache.clear();
}

/** Keeps a cached verification aligned after the session's activity timestamp was touched. */
export function touchCachedSession(token: string | undefined, updatedAt: Date): void {
	if (!token) return;
	const cached = sessionCache.peek(token);
	if (cached?.session) cached.session.updatedAt = updatedAt;
}
