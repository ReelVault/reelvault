import { afterEach, expect, setSystemTime, test } from "bun:test";

import { resetBootConfigSnapshot } from "@/config/server/boot.config";
import { systemSettingsStore } from "@/config/system-settings.store";

import {
	effectiveSessionExpiryMs,
	isSessionActiveAt,
	isSessionWithinPolicy,
	resolveSessionLimits,
	serverSessionLifetimeSeconds,
	sessionPolicyCutoffs,
} from "./session-policy.service";

const NOW = new Date("2026-06-01T12:00:00.000Z");

afterEach(() => {
	setSystemTime();
	resetBootConfigSnapshot();
	systemSettingsStore.clearRuntimeValues();
});

test("an account without overrides inherits the server lifetime and has no idle limit", () => {
	setSystemTime(NOW);
	systemSettingsStore.setRuntimeValue("auth.sessionLifetimeDays", 7);
	resetBootConfigSnapshot();

	expect(serverSessionLifetimeSeconds()).toBe(7 * 86_400);
	expect(resolveSessionLimits({})).toEqual({ lifetimeSeconds: 7 * 86_400, idleSeconds: null });
});

test("per-user limits are clamped to the server ceiling and to their own lifetime", () => {
	setSystemTime(NOW);
	systemSettingsStore.setRuntimeValue("auth.sessionLifetimeDays", 2);
	resetBootConfigSnapshot();

	expect(resolveSessionLimits({ sessionLifetimeSeconds: 365 * 86_400 })).toEqual({
		lifetimeSeconds: 2 * 86_400,
		idleSeconds: null,
	});
	expect(resolveSessionLimits({ sessionLifetimeSeconds: 3_600, sessionIdleSeconds: 86_400 })).toEqual({
		lifetimeSeconds: 3_600,
		idleSeconds: 3_600,
	});
	expect(resolveSessionLimits({ sessionIdleSeconds: 1 })).toEqual({
		lifetimeSeconds: 2 * 86_400,
		idleSeconds: 60,
	});
	expect(resolveSessionLimits({ sessionLifetimeSeconds: 1 })).toEqual({
		lifetimeSeconds: 60,
		idleSeconds: null,
	});
});

test("a session older than its lifetime or idle window stops resolving", () => {
	setSystemTime(NOW);
	systemSettingsStore.setRuntimeValue("auth.sessionLifetimeDays", 7);
	resetBootConfigSnapshot();
	const user = { sessionLifetimeSeconds: 600, sessionIdleSeconds: 120 };
	const active = { createdAt: new Date("2026-06-01T11:59:00.000Z"), updatedAt: new Date("2026-06-01T11:59:30.000Z") };
	const idle = { createdAt: new Date("2026-06-01T11:00:00.000Z"), updatedAt: new Date("2026-06-01T11:57:00.000Z") };
	const expired = { createdAt: new Date("2026-06-01T11:00:00.000Z"), updatedAt: new Date("2026-06-01T11:59:59.000Z") };

	expect(isSessionWithinPolicy(active, user, NOW)).toBe(true);
	expect(isSessionWithinPolicy(idle, user, NOW)).toBe(false);
	expect(isSessionWithinPolicy(expired, user, NOW)).toBe(false);
});

test("a per-user lifetime cannot outlive the server ceiling", () => {
	setSystemTime(NOW);
	systemSettingsStore.setRuntimeValue("auth.sessionLifetimeDays", 1);
	resetBootConfigSnapshot();
	const session = { createdAt: new Date("2026-05-30T12:00:00.000Z"), updatedAt: new Date("2026-06-01T11:59:00.000Z") };

	expect(isSessionWithinPolicy(session, {}, NOW)).toBe(false);
	expect(isSessionWithinPolicy(session, { sessionLifetimeSeconds: 3 * 86_400 }, NOW)).toBe(false);
});

test("isSessionActiveAt treats the stored-expiry boundary as expired and policy boundaries as active", () => {
	setSystemTime(NOW);
	systemSettingsStore.setRuntimeValue("auth.sessionLifetimeDays", 7);
	resetBootConfigSnapshot();
	const user = { sessionLifetimeSeconds: 600, sessionIdleSeconds: 120 };
	const base = {
		createdAt: new Date("2026-06-01T11:50:00.000Z"),
		updatedAt: new Date("2026-06-01T11:58:00.000Z"),
		expiresAt: new Date("2026-06-01T12:00:01.000Z"),
	};

	expect(isSessionActiveAt(base, user, NOW)).toBe(true);
	expect(isSessionActiveAt({ ...base, expiresAt: NOW }, user, NOW)).toBe(false);
	expect(isSessionActiveAt({ ...base, createdAt: new Date("2026-06-01T11:49:59.999Z") }, user, NOW)).toBe(false);
	expect(isSessionActiveAt({ ...base, updatedAt: new Date("2026-06-01T11:57:59.999Z") }, user, NOW)).toBe(false);
});

test("the cutoffs and the effective expiry agree with the validity check", () => {
	setSystemTime(NOW);
	systemSettingsStore.setRuntimeValue("auth.sessionLifetimeDays", 7);
	resetBootConfigSnapshot();
	const user = { sessionLifetimeSeconds: 600, sessionIdleSeconds: 120 };
	const session = {
		createdAt: new Date("2026-06-01T11:55:00.000Z"),
		updatedAt: new Date("2026-06-01T11:59:30.000Z"),
		expiresAt: new Date("2026-06-02T00:00:00.000Z"),
	};

	expect(sessionPolicyCutoffs(user, NOW)).toEqual({
		createdAfter: new Date("2026-06-01T11:50:00.000Z"),
		updatedAfter: new Date("2026-06-01T11:58:00.000Z"),
	});
	// The idle window ends first (11:59:30 + 120 s), before the lifetime and the stored expiry.
	expect(new Date(effectiveSessionExpiryMs(session, user)).toISOString()).toBe("2026-06-01T12:01:30.000Z");
	expect(isSessionWithinPolicy(session, user, new Date("2026-06-01T12:01:00.000Z"))).toBe(true);
	expect(isSessionWithinPolicy(session, user, new Date("2026-06-01T12:02:00.000Z"))).toBe(false);
});
