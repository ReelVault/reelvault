import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { isSessionActiveAt } from "./session-policy.service";

/**
 * Which of the given auth session ids can no longer authorize a stream at `now`:
 * missing rows, rows past Better Auth's expiry, or rows outside the account's
 * lifetime/idle policy. Mirrors the validity rule the session resolver and
 * realtime revalidation enforce.
 */
export async function findUnusableAuthSessionIds(ids: readonly string[], now: Date = new Date()): Promise<Set<string>> {
	const unique = [...new Set(ids)];
	if (unique.length === 0) return new Set();

	const rows = await sessionsRepository.findValidityByIds(unique);
	const valid = new Set<string>();
	for (const row of rows) {
		if (isSessionActiveAt(row, row, now)) valid.add(row.id);
	}

	return new Set(unique.filter((id) => !valid.has(id)));
}
