import { sessionsRepository } from "@/repositories/auth/sessions.repository";

import { effectiveSessionExpiryMs, isSessionActiveAt } from "./session-policy.service";

/** What one validity read of auth sessions found at `now`. */
export interface AuthSessionValidity {
	/** Ids that can no longer authorize a stream: missing rows, past Better Auth's expiry, or outside the account's lifetime/idle policy. */
	unusable: Set<string>;
	/** Earliest moment one of the remaining usable rows can become unusable; null when none is usable. */
	nextCheckAt: number | null;
}

/**
 * Which of the given auth session ids can no longer authorize a stream at `now`,
 * plus the earliest moment that answer can change for the ones still usable.
 * Mirrors the validity rule the session resolver and realtime revalidation enforce.
 */
export async function findAuthSessionValidity(ids: readonly string[], now: Date = new Date()): Promise<AuthSessionValidity> {
	const unique = [...new Set(ids)];
	if (unique.length === 0) return { unusable: new Set(), nextCheckAt: null };

	const rows = await sessionsRepository.findValidityByIds(unique);
	const valid = new Set<string>();
	let nextCheckAt: number | null = null;
	for (const row of rows) {
		if (!isSessionActiveAt(row, row, now)) continue;
		valid.add(row.id);
		// The same rule that just accepted the row decides when it can flip: stored
		// expiry or the account policy, whichever comes first.
		const expiresAt = effectiveSessionExpiryMs(row, row);
		if (nextCheckAt === null || expiresAt < nextCheckAt) nextCheckAt = expiresAt;
	}

	const unusable = new Set<string>();
	for (const id of unique) {
		if (!valid.has(id)) unusable.add(id);
	}

	return { unusable, nextCheckAt };
}
