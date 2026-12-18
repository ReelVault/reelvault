import { beforeEach, expect, test } from "bun:test";
import Elysia from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { selectAdminAuditLogs } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { clearRateLimitBuckets, rateLimitMiddleware } from "./rate-limit.middleware";

const db = useTestDatabase();

beforeEach(() => {
	clearRateLimitBuckets();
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
