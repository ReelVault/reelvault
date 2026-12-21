import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";

import { selectAdminAuditLogs } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { clearRateLimitBuckets, rateLimitMiddleware } from "./rate-limit.middleware";

const db = useTestDatabase();

beforeEach(() => {
	clearRateLimitBuckets();
});

afterEach(() => {
	setSystemTime();
});

test("a route rate-limit refusal is recorded as a security audit event", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.get("/limited", () => "ok", { rateLimit: { name: "rate-limit-audit", max: 1, windowMs: 60_000 } });
	const headers = {
		"x-reelvault-client-ip": "203.0.113.50",
		"x-request-id": "req-rate-limit",
		"user-agent": "audit-test",
	};

	expect((await app.handle(new Request("http://localhost/limited", { headers }))).status).toBe(200);
	const limited = await app.handle(new Request("http://localhost/limited", { headers }));

	expect(limited.status).toBe(429);
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 1);
	const rows = await selectAdminAuditLogs(db.client());
	expect(rows).toMatchObject([
		{
			resourceType: "auth.rate_limit",
			resourceId: "rate-limit-audit",
			requestId: "req-rate-limit",
			ipAddress: "203.0.113.50",
			userAgent: "audit-test",
		},
	]);
	expect(JSON.parse(rows[0]?.afterJson ?? "{}")).toEqual({
		outcome: "denied",
		code: "rate_limit.exceeded",
		scope: "route",
		route: "rate-limit-audit",
		path: "/limited",
		retryAfterSeconds: 60,
	});
});

test("repeated refusals of one key are audited once per window while another key is still audited", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.get("/limited", () => "ok", { rateLimit: { name: "rate-limit-audit-cap", max: 1, windowMs: 60_000 } });
	const firstClient = { "x-reelvault-client-ip": "203.0.113.51" };
	const secondClient = { "x-reelvault-client-ip": "203.0.113.52" };

	for (let index = 0; index < 4; index += 1) {
		const response = await app.handle(new Request("http://localhost/limited", { headers: firstClient }));
		expect(response.status).toBe(index === 0 ? 200 : 429);
	}
	for (let index = 0; index < 2; index += 1) {
		const response = await app.handle(new Request("http://localhost/limited", { headers: secondClient }));
		expect(response.status).toBe(index === 0 ? 200 : 429);
	}

	await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 2);
	await Bun.sleep(20);
	expect(
		(await selectAdminAuditLogs(db.client())).map((row) => row.ipAddress ?? "").toSorted((left, right) => left.localeCompare(right)),
	).toEqual(["203.0.113.51", "203.0.113.52"]);

	setSystemTime(new Date(Date.now() + 120_000));
	expect((await app.handle(new Request("http://localhost/limited", { headers: firstClient }))).status).toBe(200);
	expect((await app.handle(new Request("http://localhost/limited", { headers: firstClient }))).status).toBe(429);
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 3);
	const rows = await selectAdminAuditLogs(db.client());
	expect(rows.filter((row) => row.ipAddress === "203.0.113.51")).toHaveLength(2);
});
