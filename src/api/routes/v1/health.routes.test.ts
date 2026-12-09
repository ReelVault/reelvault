import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/rate-limit.middleware";
import { mediaRepository } from "@/repositories/media-files.repository";
import { sessionResolver } from "@/services/auth/session-resolver.service";
import { healthService } from "@/services/server/health.service";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { healthRoutes } from "./health.routes";

// Readiness reads the migrated test database. Only the failure case stubs the probe, to
// simulate an outage the test database cannot produce on its own.
useTestDatabase();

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
	stubs.push(stubMethod(mediaRepository, "ping", () => Promise.reject(new Error("db down"))));

	const res = await app.handle(new Request("http://localhost/v1/health/live"));

	expect(res.status).toBe(200);
	expect(((await res.json()) as { status: string }).status).toBe("ok");
});

test("ready is 200 while the database answers", async () => {
	const res = await app.handle(new Request("http://localhost/v1/health/ready"));
	const body = (await res.json()) as { status: string; subsystems: Array<{ name: string; status: string }> };

	expect(res.status).toBe(200);
	expect(body.status).toBe("ok");
	expect(body.subsystems).toEqual([{ name: "database", status: "healthy" }]);
});

test("ready is 503 when the database does not answer", async () => {
	stubs.push(stubMethod(mediaRepository, "ping", () => Promise.reject(new Error("db down"))));

	const res = await app.handle(new Request("http://localhost/v1/health/ready"));
	const body = (await res.json()) as { status: string; subsystems: Array<{ status: string }> };

	expect(res.status).toBe(503);
	expect(body.status).toBe("degraded");
	expect(body.subsystems[0]?.status).toBe("unavailable");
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

test("an administrator asking for ?fresh=true still gets the full diagnostics", async () => {
	stubs.push(
		stubMethod(healthService, "check", () =>
			Promise.resolve({
				status: "ok" as const,
				timestamp: "2026-01-01T00:00:00.000Z",
				uptime: 86_400,
				environment: "production",
				subsystems: [{ name: "disk", status: "healthy" as const, message: "346.8 GB free" }],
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
