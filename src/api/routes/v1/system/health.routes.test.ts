import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { sessionResolver } from "@/services/auth/sessions/session-resolver.service";
import { healthService } from "@/services/server/health.service";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { healthRoutes } from "./health.routes";

// Readiness reads the migrated test database. Only the failure case stubs the probe, to
// simulate an outage the test database cannot produce on its own.
const db = useTestDatabase();

const stubs: Array<{ restore(): void }> = [];
afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	setSystemTime();
});

// The rate limiter and the readiness cache are process-global. Clear the buckets
// and move the clock past the previous probe's TTL so each case sees a fresh result.
let clock = Date.parse("2027-01-01T00:00:00.000Z");
beforeEach(() => {
	clearRateLimitBuckets();
	setSystemTime(new Date(clock));
	clock += 10_000;
});

// Production mounts the routes under /v1 (`apiRouter` in src/api/routes/api.routes.ts). The prefix
// matters: the global limiter exempts /v1/health, so only the real path gets that exemption.
const app = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(healthRoutes);

test("live answers while the database is down, because it probes nothing", async () => {
	stubs.push(
		stubMethod(databaseFactory, "ping", () => {
			throw new Error("db down");
		}),
	);

	const res = await app.handle(new Request("http://localhost/v1/health/live"));

	expect(res.status).toBe(200);
	expect(((await res.json()) as { status: string }).status).toBe("ok");
});

test("an anonymous liveness probe gets status without the process uptime", async () => {
	stubs.push(stubMethod(process, "uptime", () => 86_400));

	const res = await app.handle(new Request("http://localhost/v1/health/live"));

	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({ status: "ok", uptime: 0 });
});

test("an administrator liveness probe still gets the process uptime", async () => {
	stubs.push(
		stubMethod(process, "uptime", () => 86_400),
		stubMethod(sessionResolver, "fromSessionCookie", () =>
			Promise.resolve({ user: { id: "user-1", role: "admin" }, session: null, profile: null }),
		),
	);

	const res = await app.handle(
		new Request("http://localhost/v1/health/live", { headers: { cookie: "better-auth.session_token=admin-live-token" } }),
	);

	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({ status: "ok", uptime: 86_400 });
});

test("ready is 200 while the database answers", async () => {
	const res = await app.handle(new Request("http://localhost/v1/health/ready"));
	const body = (await res.json()) as { status: string; apiContractVersion: string; subsystems: Array<{ name: string; status: string }> };

	expect(res.status).toBe(200);
	expect(body.status).toBe("ok");
	// Readiness reports the oldest contract still answered, not the current 1.7.0 contract of `GET /server`.
	expect(body.apiContractVersion).toBe("1.6.0");
	expect(body.subsystems).toEqual([{ name: "database", status: "healthy" }]);
});

test("ready is 503 when the database does not answer", async () => {
	stubs.push(
		stubMethod(databaseFactory, "ping", () => {
			throw new Error("db down");
		}),
	);

	const res = await app.handle(new Request("http://localhost/v1/health/ready"));
	const body = (await res.json()) as { status: string; subsystems: Array<{ status: string }> };

	expect(res.status).toBe(503);
	expect(body.status).toBe("degraded");
	expect(body.subsystems[0]?.status).toBe("unavailable");
});

function stubReadyCheck(): void {
	stubs.push(
		stubMethod(healthService, "checkReady", () =>
			Promise.resolve({
				status: "ok" as const,
				timestamp: "2026-01-01T00:00:00.000Z",
				uptime: 86_400,
				environment: "production",
				subsystems: [{ name: "database", status: "healthy" as const, message: "1 ms" }],
				apiContractVersion: "1.6.0",
			}),
		),
	);
}

test("an anonymous readiness probe gets subsystem status without uptime, environment or subsystem messages", async () => {
	stubReadyCheck();

	const res = await app.handle(new Request("http://localhost/v1/health/ready"));

	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({
		status: "ok",
		timestamp: "2026-01-01T00:00:00.000Z",
		uptime: 0,
		environment: "",
		subsystems: [{ name: "database", status: "healthy" }],
		apiContractVersion: "1.6.0",
	});
});

test("an administrator readiness probe still gets uptime, environment and subsystem messages", async () => {
	stubReadyCheck();
	stubs.push(
		stubMethod(sessionResolver, "fromSessionCookie", () =>
			Promise.resolve({ user: { id: "user-1", role: "admin" }, session: null, profile: null }),
		),
	);

	const res = await app.handle(
		new Request("http://localhost/v1/health/ready", { headers: { cookie: "better-auth.session_token=admin-ready-token" } }),
	);

	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({
		status: "ok",
		timestamp: "2026-01-01T00:00:00.000Z",
		uptime: 86_400,
		environment: "production",
		subsystems: [{ name: "database", status: "healthy", message: "1 ms" }],
		apiContractVersion: "1.6.0",
	});
});

test("?fresh=true bypasses the cache only for an authenticated admin", async () => {
	const requestedFresh: Array<boolean | undefined> = [];
	stubs.push(
		stubMethod(healthService, "check", (options: { fresh?: boolean | undefined } | undefined) => {
			requestedFresh.push(options?.fresh);

			return Promise.resolve({
				status: "ok",
				timestamp: "2026-01-01T00:00:00.000Z",
				uptime: 1,
				environment: "test",
				subsystems: [{ name: "database", status: "healthy" }],
				apiContractVersion: "contract-1",
			});
		}),
	);

	const anonymous = await app.handle(new Request("http://localhost/v1/health?fresh=true"));
	expect(anonymous.status).toBe(200);
	expect(anonymous.headers.get("X-Health-Fresh")).toBe("false");
	expect(requestedFresh[0]).toBe(false);

	stubs.push(
		stubMethod(sessionResolver, "fromSessionCookie", () =>
			Promise.resolve({ user: { id: "user-1", role: "admin" }, session: null, profile: null }),
		),
	);
	const admin = await app.handle(
		new Request("http://localhost/v1/health?fresh=true", { headers: { cookie: "better-auth.session_token=admin-token" } }),
	);

	expect(admin.status).toBe(200);
	expect(admin.headers.get("X-Health-Fresh")).toBe("true");
	expect(requestedFresh[1]).toBe(true);
});

test("a cross-site navigation cannot trigger the fresh probes, but an explicit header can", async () => {
	const requestedFresh: Array<boolean | undefined> = [];
	stubs.push(
		stubMethod(healthService, "check", (options: { fresh?: boolean | undefined } | undefined) => {
			requestedFresh.push(options?.fresh);

			return Promise.resolve({
				status: "ok",
				timestamp: "2026-01-01T00:00:00.000Z",
				uptime: 1,
				environment: "test",
				subsystems: [{ name: "database", status: "healthy" }],
				apiContractVersion: "contract-1",
			});
		}),
	);
	stubs.push(
		stubMethod(sessionResolver, "fromSessionCookie", () =>
			Promise.resolve({ user: { id: "user-1", role: "admin" }, session: null, profile: null }),
		),
	);

	const navigation = await app.handle(
		new Request("http://localhost/v1/health?fresh=true", {
			headers: { cookie: "better-auth.session_token=admin-token", "sec-fetch-mode": "navigate" },
		}),
	);
	expect(navigation.headers.get("X-Health-Fresh")).toBe("false");
	expect(requestedFresh[0]).toBe(false);

	const explicit = await app.handle(
		new Request("http://localhost/v1/health?fresh=true", {
			headers: { cookie: "better-auth.session_token=admin-token", "sec-fetch-mode": "navigate", "x-health-fresh": "true" },
		}),
	);
	expect(explicit.headers.get("X-Health-Fresh")).toBe("true");
	expect(requestedFresh[1]).toBe(true);
});

test("an anonymous caller gets subsystem status without disk, memory, uptime or environment", async () => {
	stubs.push(
		stubMethod(healthService, "check", () =>
			Promise.resolve({
				status: "ok" as const,
				timestamp: "2026-01-01T00:00:00.000Z",
				uptime: 86_400,
				environment: "production",
				subsystems: [
					{ name: "disk", status: "healthy" as const, message: "346.8 GB free" },
					{ name: "memory", status: "healthy" as const, message: "14528 MB free" },
				],
				apiContractVersion: "1.6.0",
			}),
		),
	);

	const res = await app.handle(new Request("http://localhost/v1/health"));

	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({
		status: "ok",
		timestamp: "2026-01-01T00:00:00.000Z",
		uptime: 0,
		environment: "",
		subsystems: [
			{ name: "disk", status: "healthy" },
			{ name: "memory", status: "healthy" },
		],
		apiContractVersion: "1.6.0",
	});
});

test("a read-only API key acting as an administrator gets the redacted health result for ?fresh=true", async () => {
	stubs.push(
		stubMethod(healthService, "check", () =>
			Promise.resolve({
				status: "ok" as const,
				timestamp: "2026-01-01T00:00:00.000Z",
				uptime: 86_400,
				environment: "production",
				subsystems: [
					{ name: "disk", status: "healthy" as const, message: "346.8 GB free" },
					{ name: "memory", status: "healthy" as const, message: "14528 MB free" },
				],
				apiContractVersion: "1.6.0",
			}),
		),
		stubMethod(sessionResolver, "fromApiKey", () =>
			Promise.resolve({
				user: { id: "user-1", role: "admin" },
				session: null,
				profile: null,
				apiKey: { id: "key-1", scope: "read_only" },
			}),
		),
	);

	const res = await app.handle(new Request("http://localhost/v1/health?fresh=true", { headers: { "x-api-key": "rv_read-only" } }));

	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({
		status: "ok",
		timestamp: "2026-01-01T00:00:00.000Z",
		uptime: 0,
		environment: "",
		subsystems: [
			{ name: "disk", status: "healthy" },
			{ name: "memory", status: "healthy" },
		],
		apiContractVersion: "1.6.0",
	});
});

test("an administrator asking for ?fresh=true still gets the full diagnostics", async () => {
	stubs.push(
		stubMethod(healthService, "check", () =>
			Promise.resolve({
				status: "ok" as const,
				timestamp: "2026-01-01T00:00:00.000Z",
				uptime: 86_400,
				environment: "production",
				subsystems: [{ name: "disk", status: "healthy" as const, message: "346.8 GB free" }],
				apiContractVersion: "1.6.0",
			}),
		),
		stubMethod(sessionResolver, "fromSessionCookie", () =>
			Promise.resolve({ user: { id: "user-1", role: "admin" }, session: null, profile: null }),
		),
	);

	const res = await app.handle(
		new Request("http://localhost/v1/health?fresh=true", { headers: { cookie: "better-auth.session_token=admin-details-token" } }),
	);
	const body = (await res.json()) as { uptime: number; subsystems: Array<{ message?: string }> };

	expect(body.uptime).toBe(86_400);
	expect(body.subsystems[0]?.message).toBe("346.8 GB free");
});

async function seedAdminProfile(profileId: string, policyId: string, rules: Record<string, boolean>): Promise<void> {
	profilesRepository.invalidateCached(profileId);
	await insertUsers(db.client(), { id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	await insertProfilePolicies(db.client(), { id: policyId, name: "Policy", rules });
	await insertProfiles(db.client(), { id: profileId, userId: "admin-1", name: "Kiosk", policyId });
}

function stubHealthCheck(requestedFresh: Array<boolean | undefined>): void {
	stubs.push(
		stubMethod(healthService, "check", (options: { fresh?: boolean | undefined } | undefined) => {
			requestedFresh.push(options?.fresh);

			return Promise.resolve({
				status: "ok" as const,
				timestamp: "2026-01-01T00:00:00.000Z",
				uptime: 86_400,
				environment: "production",
				subsystems: [
					{ name: "disk", status: "healthy" as const, message: "346.8 GB free" },
					{ name: "memory", status: "healthy" as const, message: "14528 MB free" },
				],
				apiContractVersion: "1.6.0",
			});
		}),
	);
}

function freshAsProfile(profileId: string): Request {
	return new Request("http://localhost/v1/health?fresh=true", {
		headers: { authorization: "Bearer admin-session", "x-profile-id": profileId },
	});
}

test("an administrator on an unlocked profile gets the full diagnostics and fresh probes for ?fresh=true", async () => {
	await seedAdminProfile("profile-open", "policy-open", { "profiles.lockSwitching": false });
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const requestedFresh: Array<boolean | undefined> = [];
	stubHealthCheck(requestedFresh);

	const res = await app.handle(freshAsProfile("profile-open"));

	expect(res.status).toBe(200);
	expect(requestedFresh).toEqual([true]);
	expect(await res.json()).toEqual({
		status: "ok",
		timestamp: "2026-01-01T00:00:00.000Z",
		uptime: 86_400,
		environment: "production",
		subsystems: [
			{ name: "disk", status: "healthy", message: "346.8 GB free" },
			{ name: "memory", status: "healthy", message: "14528 MB free" },
		],
		apiContractVersion: "1.6.0",
	});
});

test("an administrator on a switch-locked profile gets the redacted diagnostics and no fresh probes for ?fresh=true", async () => {
	await seedAdminProfile("profile-locked", "policy-lock", { "profiles.lockSwitching": true });
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const requestedFresh: Array<boolean | undefined> = [];
	stubHealthCheck(requestedFresh);

	const res = await app.handle(freshAsProfile("profile-locked"));

	expect(res.status).toBe(200);
	expect(requestedFresh).toEqual([false]);
	expect(await res.json()).toEqual({
		status: "ok",
		timestamp: "2026-01-01T00:00:00.000Z",
		uptime: 0,
		environment: "",
		subsystems: [
			{ name: "disk", status: "healthy" },
			{ name: "memory", status: "healthy" },
		],
		apiContractVersion: "1.6.0",
	});
});
