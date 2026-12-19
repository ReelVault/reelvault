import { AUTH_SESSION_LIFETIME_SECONDS, sessionLifetimeSeconds } from "@/config/definitions/system.definitions";
import { bootConfig } from "@/config/server/boot.config";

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

/** The boot-frozen server-wide ceiling (`auth.sessionLifetimeDays` is restart-required). */
export function serverSessionLifetimeSeconds(): number {
	const days = bootConfig.session.lifetimeDays;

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
	const { createdAfter, updatedAfter } = sessionPolicyCutoffs(user, now);
	if (new Date(session.createdAt).getTime() < createdAfter.getTime()) return false;
	if (updatedAfter !== null && new Date(session.updatedAt).getTime() < updatedAfter.getTime()) return false;

	return true;
}

/** The age cutoffs a session must still beat under `user`'s policy at `now`; shared by the validity check and list queries. */
export interface SessionPolicyCutoffs {
	createdAfter: Date;
	updatedAfter: Date | null;
}

export function sessionPolicyCutoffs(user: SessionPolicyInput, now: Date): SessionPolicyCutoffs {
	const { lifetimeSeconds, idleSeconds } = resolveSessionLimits(user);

	return {
		createdAfter: new Date(now.getTime() - lifetimeSeconds * 1000),
		updatedAfter: idleSeconds === null ? null : new Date(now.getTime() - idleSeconds * 1000),
	};
}

/**
 * Whether a session can still authorize work at `now`: its stored expiry must be
 * strictly in the future (`expiresAt <= now` is expired), and it must also pass
 * the account's lifetime/idle policy (whose cutoffs treat the exact boundary as
 * still inside the window). Shared by session resolution/realtime revalidation
 * and the playback-stream expiry sweep.
 */
export function isSessionActiveAt(
	session: { createdAt: Date | string; updatedAt: Date | string; expiresAt: Date | string },
	user: SessionPolicyInput,
	now: Date,
): boolean {
	return new Date(session.expiresAt).getTime() > now.getTime() && isSessionWithinPolicy(session, user, now);
}

/**
 * The moment a session stops being usable: its stored expiry or the account
 * policy (lifetime from `createdAt`, idle from `updatedAt`), whichever is first.
 * Better Auth's `expiresAt` alone is a sliding value, not the account limit.
 */
export function effectiveSessionExpiryMs(
	session: { createdAt: Date | string; updatedAt: Date | string; expiresAt: Date | string },
	user: SessionPolicyInput,
): number {
	const { lifetimeSeconds, idleSeconds } = resolveSessionLimits(user);
	const lifetimeEnd = new Date(session.createdAt).getTime() + lifetimeSeconds * 1000;
	const idleEnd = idleSeconds === null ? Number.POSITIVE_INFINITY : new Date(session.updatedAt).getTime() + idleSeconds * 1000;

	return Math.min(new Date(session.expiresAt).getTime(), lifetimeEnd, idleEnd);
}
