import { AUTH_SESSION_LIFETIME_SECONDS, sessionLifetimeSeconds } from "@/config/definitions/system.definitions";
import { systemSettingsStore } from "@/config/system-settings.store";

/** Nothing shorter than a minute is useful, and nothing longer than the server ceiling is safe. */
export const MIN_SESSION_LIFETIME_SECONDS = 60;
export const MIN_SESSION_IDLE_SECONDS = 60;

export interface SessionLimits {
	lifetimeSeconds: number;
	idleSeconds: number | null;
}

export interface SessionPolicyInput {
	sessionLifetimeSeconds?: number | null | undefined;
	sessionIdleSeconds?: number | null | undefined;
}

function positiveSeconds(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/** The live server-wide ceiling; the boot default applies when the setting is absent. */
export function serverSessionLifetimeSeconds(): number {
	const days = systemSettingsStore.get("auth.sessionLifetimeDays");

	return Number.isFinite(days) && days >= 1 ? sessionLifetimeSeconds(days) : AUTH_SESSION_LIFETIME_SECONDS;
}

/**
 * Per-user limits are clamped to the server ceiling so an account can never
 * outlive the installation's policy. An idle timeout never exceeds its own
 * lifetime.
 */
export function resolveSessionLimits(user: SessionPolicyInput): SessionLimits {
	const ceiling = serverSessionLifetimeSeconds();
	const requestedLifetime = positiveSeconds(user.sessionLifetimeSeconds);
	const lifetimeSeconds = Math.min(Math.max(requestedLifetime ?? ceiling, MIN_SESSION_LIFETIME_SECONDS), ceiling);
	const requestedIdle = positiveSeconds(user.sessionIdleSeconds);
	const idleSeconds = requestedIdle === null ? null : Math.min(Math.max(requestedIdle, MIN_SESSION_IDLE_SECONDS), lifetimeSeconds);

	return { lifetimeSeconds, idleSeconds };
}

/**
 * Checked on every cookie resolution, including a hit on the short-lived session
 * cache. Missing timestamps fall back to "now" only for stubbed sessions — a
 * real Better Auth row always carries both dates.
 */
export function isSessionWithinPolicy(
	session: { createdAt: Date | string; updatedAt: Date | string },
	user: SessionPolicyInput,
	now: Date,
): boolean {
	const { lifetimeSeconds, idleSeconds } = resolveSessionLimits(user);
	const ageMs = now.getTime() - new Date(session.createdAt).getTime();
	const idleMs = now.getTime() - new Date(session.updatedAt).getTime();

	if (ageMs > lifetimeSeconds * 1000) return false;
	if (idleSeconds !== null && idleMs > idleSeconds * 1000) return false;

	return true;
}
