import { eq } from "drizzle-orm";

import { serverConstants } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { MemoryCache } from "@/utils/cache/memory.cache";

const table = schema.profileSessionLocks;

/**
 * Read on every authenticated request, so the answer per session is cached the
 * same way the profile row is. Every write below drops the session's entry.
 */
const lockCache = new MemoryCache<string | null>({
	ttlMs: serverConstants.auth.profileCacheTtlMs,
	maxSize: serverConstants.auth.profileCacheMaxEntries,
	name: "profile-session-lock",
});

export const profileSessionLocksRepository = {
	/** The profile the session is locked to, or null. A warm hit (null included) returns without a promise. */
	findProfileId(sessionId: string): string | null | Promise<string | null> {
		const cached = lockCache.peek(sessionId);
		if (cached !== undefined) return cached;

		return lockCache.getOrSet(sessionId, async () => {
			const [row] = await databaseFactory
				.getClient()
				.select({ profileId: table.profileId })
				.from(table)
				.where(eq(table.sessionId, sessionId))
				.limit(1);

			return row?.profileId ?? null;
		});
	},

	async lock(sessionId: string, profileId: string): Promise<void> {
		const now = new Date();
		await databaseFactory
			.getClient()
			.insert(table)
			.values({ sessionId, profileId, createdAt: now, updatedAt: now })
			.onConflictDoUpdate({ target: table.sessionId, set: { profileId, updatedAt: now } });
		lockCache.delete(sessionId);
	},

	async release(sessionId: string): Promise<void> {
		await databaseFactory.getClient().delete(table).where(eq(table.sessionId, sessionId));
		lockCache.delete(sessionId);
	},

	/** A fresh test database or a restore replaces the rows underneath. */
	invalidateAll(): void {
		lockCache.clear();
	},
};
