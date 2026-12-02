import type { SessionStore } from "./session.store";
import { canReserveStreamingSession } from "./session-capacity.policy";

/**
 * Tracks slots reserved for sessions that are queued/starting but don't have
 * a running FFmpeg process yet, so the capacity check in `reserve()` accounts
 * for in-flight work, not just already-running sessions.
 */
export class SessionReservationTracker {
	private readonly reservedIds = new Set<string>();
	private readonly sessionUsers = new Map<string, string>();
	private readonly store: SessionStore;
	private readonly maxSessionsResolver: number | (() => number);
	private readonly maxSessionsPerUserResolver: number | (() => number | undefined) | undefined;

	constructor(store: SessionStore, maxSessions: number | (() => number), maxSessionsPerUser?: number | (() => number | undefined)) {
		this.store = store;
		this.maxSessionsResolver = maxSessions;
		this.maxSessionsPerUserResolver = maxSessionsPerUser;
	}

	private get maxSessions(): number {
		return typeof this.maxSessionsResolver === "function" ? this.maxSessionsResolver() : this.maxSessionsResolver;
	}

	private get maxSessionsPerUser(): number | undefined {
		if (this.maxSessionsPerUserResolver === undefined) return undefined;

		return typeof this.maxSessionsPerUserResolver === "function" ? this.maxSessionsPerUserResolver() : this.maxSessionsPerUserResolver;
	}

	reserve(sessionId: string, userId?: string, excludeSessionId?: string): boolean {
		const alreadyAllocated = this.store.isAttached(sessionId) || this.reservedIds.has(sessionId);

		let activeUserSessions: number | undefined;
		let reservedUserSessions: number | undefined;

		if (userId && this.maxSessionsPerUser !== undefined) {
			({ active: activeUserSessions, reserved: reservedUserSessions } = this.countUserSessions(userId, excludeSessionId));
		}

		const canReserve = canReserveStreamingSession({
			activeSessions: this.store.attachedCount(excludeSessionId),
			// A session mid seek-restart is both attached and force-reserved — counting
			// its reservation on top of the attached slot double-books it and causes
			// spurious capacity rejections. Only count slots without a process.
			reservedSessions: this.countReservedNotActive(excludeSessionId),
			maxSessions: this.maxSessions,
			activeUserSessions,
			reservedUserSessions,
			maxSessionsPerUser: this.maxSessionsPerUser,
			alreadyAllocated,
		});
		if (!canReserve) return false;

		if (!alreadyAllocated) this.reservedIds.add(sessionId);

		if (userId) this.sessionUsers.set(sessionId, userId);

		return true;
	}

	/**
	 * Which limit turned a reservation away: the user's own cap (when set and reached) or the
	 * server-wide one, with how many sessions already hold a slot under that limit.
	 */
	explainCapacityLimit(userId?: string): { scope: "user" | "server"; limit: number; active: number } {
		const perUserLimit = this.maxSessionsPerUser;
		let userActive = 0;
		if (userId && perUserLimit !== undefined) {
			const counts = this.countUserSessions(userId);
			userActive = counts.active + counts.reserved;

			if (userActive >= perUserLimit) return { scope: "user", limit: perUserLimit, active: userActive };
		}

		return { scope: "server", limit: this.maxSessions, active: this.store.attachedCount() + this.countReservedNotActive() };
	}

	release(sessionId: string): void {
		this.reservedIds.delete(sessionId);
		if (!this.store.has(sessionId)) {
			this.sessionUsers.delete(sessionId);
		}
	}

	/**
	 * Unconditionally reserves the slot vacated by a session whose process was
	 * just stopped (e.g. before a seek restart). No capacity check: the slot
	 * was already accounted for as active a moment ago, so it's guaranteed free.
	 */
	forceReserve(sessionId: string, userId?: string): void {
		this.reservedIds.add(sessionId);
		if (userId) this.sessionUsers.set(sessionId, userId);
	}

	markStarted(sessionId: string): void {
		this.reservedIds.delete(sessionId);
	}

	/**
	 * True when a session has been reserved but has no running process yet —
	 * i.e. a stream-init job is already queued/in-flight for it.
	 */
	isPending(sessionId: string): boolean {
		return this.reservedIds.has(sessionId) && !this.store.isAttached(sessionId);
	}

	get reservedCount(): number {
		return this.reservedIds.size;
	}

	/** Slots a user holds: attached sessions, and reserved ones without a process (`excludeId` is not counted). */
	private countUserSessions(userId: string, excludeId?: string): { active: number; reserved: number } {
		let active = 0;
		let reserved = 0;
		for (const [id, uid] of this.sessionUsers) {
			if (uid !== userId) continue;
			if (id === excludeId) continue;

			if (this.store.isAttached(id)) active++;
			else if (this.reservedIds.has(id)) reserved++;
		}

		return { active, reserved };
	}

	private countReservedNotActive(excludeId?: string): number {
		let count = 0;
		for (const id of this.reservedIds) {
			if (id === excludeId) continue;
			if (!this.store.isAttached(id)) count++;
		}

		return count;
	}

	unbindUser(sessionId: string): void {
		this.sessionUsers.delete(sessionId);
	}

	getUserForSession(sessionId: string): string | undefined {
		return this.sessionUsers.get(sessionId);
	}

	clear(): void {
		this.reservedIds.clear();
		this.sessionUsers.clear();
	}
}
