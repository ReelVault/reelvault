import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { adminService } from "@/services/admin/admin.service";
import { safeParseJson } from "@/utils/text/json.utils";
import { metadataOrphanPurgeWorker } from "@/workers/definitions/metadata/metadata-orphan-purge.worker";
import { workerService } from "@/workers/worker.service";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertAdminAuditLogs,
	insertMetadata,
	insertResourceMetrics,
	insertUsers,
	selectMetadata,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminSystemRoutes } from "./admin-system.routes";

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminSystemRoutes);
const stubs: Array<{ restore(): void }> = [];
const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const sampledAt = new Date(NOW - 10 * 60_000);
const headers = { authorization: "Bearer admin" };

beforeEach(async () => {
	workerService.registry.register(metadataOrphanPurgeWorker);
	setSystemTime(new Date(NOW));
	await insertUsers(db.client(), { id: "admin-1", name: "admin-1", email: "admin-1@example.com", emailVerified: true, role: "admin" });
	stubs.push(stubSignedInSession("admin-1", "admin"));
});

afterEach(() => {
	workerService.registry.unregister(metadataOrphanPurgeWorker.id);
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	setSystemTime();
});

test("a stats response served from the stale snapshot carries the stale header", async () => {
	const realStats = adminService.statsWithFreshness.bind(adminService);
	stubs.push(
		stubMethod(adminService, "statsWithFreshness", async () => ({
			value: (await realStats()).value,
			stale: true,
		})),
	);

	const response = await app.handle(new Request("http://localhost/admin/system", { headers }));

	expect(response.status).toBe(200);
	expect(response.headers.get("X-Admin-Stats-Stale")).toBe("1");
});

test("resource history export answers with an attachment carrying the sampled row", async () => {
	await insertResourceMetrics(db.client(), {
		id: "sample-1",
		cpuUsedPercent: 12.5,
		cpuLoadAvg1: 0.4,
		cpuLoadAvg5: 0.3,
		cpuLoadAvg15: 0.2,
		memoryUsedMb: 4096,
		memoryTotalMb: 8192,
		memoryPercent: 40,
		diskUsedGb: 61,
		diskTotalGb: 100,
		diskPercent: 61,
		pressure: "low",
		activeStreams: 0,
		activeWorkers: { scanning: 2, transcode: 1 },
		retentionUntil: new Date(NOW + 3_600_000),
		createdAt: sampledAt,
		updatedAt: sampledAt,
	});

	const response = await app.handle(new Request("http://localhost/admin/system/resources/export?hours=1&format=json", { headers }));

	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("application/json");
	expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="resources-1h.json"');
	expect(JSON.parse(await response.text())).toEqual([
		{
			timestamp: "2026-01-01T11:50:00.000Z",
			cpuPercent: 12.5,
			memoryPercent: 40,
			diskPercent: 61,
			pressure: "low",
			activeWorkers: '{"scanning":2,"transcode":1}',
		},
	]);
});

test("the resource history window still clamps an over-large hours value to the 24-hour maximum", async () => {
	const response = await app.handle(new Request("http://localhost/admin/system/resources/export?hours=9999&format=json", { headers }));

	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="resources-24h.json"');
});

test("the audit summary still clamps an out-of-range limit instead of refusing it", async () => {
	for (const query of ["?limit=0", "?limit=999"]) {
		const response = await app.handle(new Request(`http://localhost/admin/audit/summary${query}`, { headers }));

		expect(response.status).toBe(200);
	}
});

test("audit export answers with an attachment carrying the matching stored entry", async () => {
	await insertAdminAuditLogs(db.client(), {
		id: "audit-export-1",
		action: "create",
		resourceType: "export_probe",
		resourceId: "probe-1",
		summary: "seeded for export",
		createdAt: new Date(NOW - 5 * 60_000),
	});

	const response = await app.handle(new Request("http://localhost/admin/audit/export?format=jsonl&resourceType=export_probe", { headers }));

	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("application/x-ndjson; charset=utf-8");
	expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="audit-2026-01-01.jsonl"');
	expect(JSON.parse((await response.text()).trimEnd())).toEqual({
		id: "audit-export-1",
		actorUserId: null,
		action: "create",
		resourceType: "export_probe",
		resourceId: "probe-1",
		resourceName: null,
		summary: "seeded for export",
		before: null,
		after: null,
		requestId: null,
		ipAddress: null,
		userAgent: null,
		createdAt: "2026-01-01T11:55:00.000Z",
	});
});

test("an orphan purge request returns an operation id and leaves the sweep to the worker", async () => {
	await insertMetadata(db.client(), [
		{ id: "orphan-1", stableKey: "orphan-1", title: "One", type: "movie", releaseDate: "2020-01-01" },
		{ id: "orphan-2", stableKey: "orphan-2", title: "Two", type: "movie", releaseDate: "2020-01-01" },
	]);

	const response = await app.handle(new Request("http://localhost/admin/metadata/orphans", { method: "DELETE", headers }));

	const body = safeParseJson(await response.text());
	const operations = await db.client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);
	const remaining = await selectMetadata(db.client());

	expect(response.status).toBe(202);
	expect(body).toEqual({ success: true, operationId: operations[0]?.id, status: "pending" });
	expect(remaining.map((row) => row.id)).toEqual(["orphan-1", "orphan-2"]);
});
