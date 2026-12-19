import type { schema } from "@/integrations/drizzle-orm/database.schema";

export type PushDeviceSeed = typeof schema.pushDevices.$inferInsert;

/** The moment every seeded device was last seen, so no test depends on the clock. */
export const PUSH_SEEDED_AT = new Date("2026-01-01T00:00:00Z");

/** An Android device row as registration stores it, for a test to seed. */
export function pushDeviceSeed(
	id: string,
	userId: string,
	token: string,
	profileId: string | null = null,
	failureCount = 0,
): PushDeviceSeed {
	return {
		id,
		userId,
		sessionId: null,
		profileId,
		platform: "android",
		token,
		failureCount,
		lastSeenAt: PUSH_SEEDED_AT,
		createdAt: PUSH_SEEDED_AT,
		updatedAt: PUSH_SEEDED_AT,
	};
}

/** The same seeded device bound to the sign-in session that registered it. */
export function pushDeviceSeedForSession(
	id: string,
	userId: string,
	token: string,
	sessionId: string,
	profileId: string | null = null,
): PushDeviceSeed {
	return { ...pushDeviceSeed(id, userId, token, profileId), sessionId };
}
