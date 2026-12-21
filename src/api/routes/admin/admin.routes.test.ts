import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PluginManifest } from "@reelvault/sdk/plugin";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { adminAuditService } from "@/services/admin/audit/admin-audit.service";
import { consentFromManifest } from "@/services/plugins/plugin-grants.service";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { mediaFilesRefreshAllWorker } from "@/workers/definitions/media/media-files-refresh-all.worker";
import { workerService } from "@/workers/worker.service";

import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertProfiles, insertSessions, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { adminRoutes } from "./admin.routes";

// Route wiring runs against the real admin services and the migrated test database.
// Only the better-auth session lookup is stubbed: it maps the bearer token to a seeded user.
// Success paths of the services themselves are tested in their own files.
const db = useTestDatabase();
const app = new Elysia().use(domainErrorsMiddleware).use(adminRoutes);
const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

async function signInAs(role: "admin" | "user"): Promise<void> {
	const id = role === "admin" ? "admin-1" : "user-1";
	await insertUsers(db.client(), { id, name: id, email: `${id}@example.com`, emailVerified: true, role });
	stubs.push(stubSignedInSession(id, role));
}

function enqueueJob(id: string, workerId: string, operationId?: string) {
	return workerJobRepository.enqueue({
		id,
		workerId,
		operationId,
		data: "{}",
		priority: 0,
		maxAttempts: 3,
		backoffType: "fixed",
		backoffDelayMs: 0,
		runAt: new Date(0),
	});
}

test("admin audit endpoint rejects unauthenticated requests", async () => {
	const response = await app.handle(new Request("http://localhost/admin/audit"));

	expect(response.status).toBe(401);
});

test("admin audit endpoint lists the entries the administrator actions recorded", async () => {
	await signInAs("admin");
	await adminAuditService.record({
		action: "update",
		resourceType: "worker_queue",
		resourceId: "all",
		summary: "cancelled pending jobs",
		context: { actorUserId: "admin-1" },
	});

	const response = await app.handle(new Request("http://localhost/admin/audit?limit=50", { headers: { authorization: "Bearer admin" } }));

	expect(response.status).toBe(200);
	// Detached audit writes from earlier test files can land in this database, so the
	// assertion looks for the recorded entry instead of counting every row.
	const body = await response.json();
	expect(body.data).toContainEqual(expect.objectContaining({ action: "update", resourceType: "worker_queue", resourceId: "all" }));
});

test("cancelling a pending job stores it as cancelled and the worker-scoped bulk cancel leaves other workers alone", async () => {
	await signInAs("admin");
	await enqueueJob("job-1", "image-processing");
	await enqueueJob("job-2", "image-processing");
	await enqueueJob("job-other", "library-scan");
	const headers = { authorization: "Bearer admin" };

	const listed = await app.handle(new Request("http://localhost/admin/jobs", { headers }));
	expect(listed.status).toBe(200);
	expect((await listed.json()).data).toHaveLength(3);

	const cancelItem = await app.handle(new Request("http://localhost/admin/jobs/job-1/cancel", { method: "POST", headers }));
	expect(cancelItem.status).toBe(200);
	expect(await workerJobRepository.findItem("job-1")).toMatchObject({ status: "cancelled" });

	const cancelWorker = await app.handle(new Request("http://localhost/admin/workers/image-processing/cancel", { method: "POST", headers }));
	expect(cancelWorker.status).toBe(200);
	expect(await cancelWorker.json()).toEqual({ success: true, cancelledCount: 1 });
	expect(await workerJobRepository.findItem("job-2")).toMatchObject({ status: "cancelled" });
	// The bulk cancel is scoped to the worker: another worker's pending job stays queued.
	expect(await workerJobRepository.findItem("job-other")).toMatchObject({ status: "pending" });
});

test("cancelling an operation through the admin routes cancels its pending jobs", async () => {
	await signInAs("admin");
	await workerOperationRepository.create({ id: "op-1", type: "library-scan" });
	await enqueueJob("job-op-1", "library-scan", "op-1");
	const headers = { authorization: "Bearer admin" };

	const operation = await app.handle(new Request("http://localhost/admin/operations/op-1", { headers }));
	expect(operation.status).toBe(200);
	expect(await operation.json()).toMatchObject({ id: "op-1", totalItems: 1 });

	const operationJobs = await app.handle(new Request("http://localhost/admin/operations/op-1/jobs", { headers }));
	expect((await operationJobs.json()).data).toEqual([expect.objectContaining({ id: "job-op-1" })]);

	const cancel = await app.handle(new Request("http://localhost/admin/operations/op-1/cancel", { method: "POST", headers }));
	expect(cancel.status).toBe(200);
	expect(await workerOperationRepository.findById("op-1")).toMatchObject({ status: "cancelled", cancelledItems: 1 });
});

test("admin worker operations expose the stored scan phase and counters", async () => {
	await signInAs("admin");
	await workerOperationRepository.create({
		id: "op-scan-progress",
		type: "library-scanning",
		referenceType: "library",
		referenceId: "lib-1",
	});
	await workerOperationRepository.writeScanProgress("op-scan-progress", {
		phase: "enqueueing",
		totalFiles: 4,
		analyzedFiles: 4,
		changedFiles: 2,
		skippedFiles: 1,
		failedFiles: 1,
	});

	const response = await app.handle(
		new Request("http://localhost/admin/operations/op-scan-progress", { headers: { authorization: "Bearer admin" } }),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		status: "pending",
		scanPhase: "enqueueing",
		totalFiles: 4,
		analyzedFiles: 4,
		changedFiles: 2,
		skippedFiles: 1,
		failedFiles: 1,
	});
});

test("plugin config for a plugin that is not installed answers 404 with its code", async () => {
	await signInAs("admin");

	const response = await app.handle(
		new Request("http://localhost/admin/plugins/no-such-plugin/config", { headers: { authorization: "Bearer admin" } }),
	);

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "plugin.not_found" });
});

test("pausing the schedule of a worker that is not registered answers 404", async () => {
	await signInAs("admin");

	const response = await app.handle(
		new Request("http://localhost/admin/workers/no-such-worker", {
			method: "PATCH",
			headers: { authorization: "Bearer admin", "content-type": "application/json" },
			body: JSON.stringify({ enabled: false }),
		}),
	);

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "worker.not_found" });
});

test("retrying a job that has not failed is refused with 409", async () => {
	await signInAs("admin");
	await enqueueJob("job-pending", "library-scan");

	const response = await app.handle(
		new Request("http://localhost/admin/jobs/job-pending/retry", { method: "POST", headers: { authorization: "Bearer admin" } }),
	);

	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "worker.item_not_retryable" });
});

test("a worker read by id answers its summary and an unknown id answers 404", async () => {
	await signInAs("admin");
	workerService.registry.register(mediaFilesRefreshAllWorker);
	try {
		const found = await app.handle(
			new Request(`http://localhost/admin/workers/${mediaFilesRefreshAllWorker.id}`, { headers: { authorization: "Bearer admin" } }),
		);
		const missing = await app.handle(
			new Request("http://localhost/admin/workers/no-such-worker", { headers: { authorization: "Bearer admin" } }),
		);

		expect(found.status).toBe(200);
		expect(await found.json()).toMatchObject({ id: mediaFilesRefreshAllWorker.id });
		expect(missing.status).toBe(404);
	} finally {
		workerService.registry.unregister(mediaFilesRefreshAllWorker.id);
	}
});

test("the watchdog endpoint reports a worker runtime that has not started", async () => {
	await signInAs("admin");

	const response = await app.handle(new Request("http://localhost/admin/workers/watchdog", { headers: { authorization: "Bearer admin" } }));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ running: false, consecutiveFailures: 0, restarts: 0, recoveredJobs: 0 });
});

test("patching a worker's triggers returns and persists server-owned trigger ids", async () => {
	await signInAs("admin");
	const workerId = "admin-patch-trigger-test";
	workerService.registry.register({ id: workerId, handler: () => undefined });
	try {
		const response = await app.handle(
			new Request(`http://localhost/admin/workers/${workerId}`, {
				method: "PATCH",
				headers: { authorization: "Bearer admin", "content-type": "application/json" },
				body: JSON.stringify({ triggers: [{ type: "daily", timeOfDay: "03:00" }] }),
			}),
		);

		expect(response.status).toBe(200);
		expect((await response.json()).triggers).toEqual([{ id: "trigger-1", type: "daily", timeOfDay: "03:00" }]);
		const summary = await app.handle(
			new Request(`http://localhost/admin/workers/${workerId}`, { headers: { authorization: "Bearer admin" } }),
		);
		expect((await summary.json()).triggers).toEqual([{ id: "trigger-1", type: "daily", timeOfDay: "03:00" }]);
	} finally {
		workerService.registry.unregister(workerId);
	}
});

interface ListBody {
	data: Array<Record<string, unknown>>;
	total: number;
	counts?: Record<string, number>;
}

const adminHeaders = { authorization: "Bearer admin" };

async function list(path: string): Promise<ListBody> {
	const response = await app.handle(new Request(`http://localhost${path}`, { headers: adminHeaders }));
	expect(response.status).toBe(200);

	return (await response.json()) as ListBody;
}

function idsOf(body: ListBody): string[] {
	return body.data.map((row) => String(row.id));
}

function sortedIdsOf(body: ListBody): string[] {
	return idsOf(body).toSorted();
}

describe("admin users list query contract", () => {
	async function seedUsers(): Promise<void> {
		await signInAs("admin");
		await db
			.client()
			.insert(schema.users)
			.values([
				{
					id: "u-alice",
					name: "alice",
					email: "alice@example.com",
					emailVerified: true,
					createdAt: new Date("2026-01-01T00:00:00Z"),
				},
				{
					id: "u-bob",
					name: "bob",
					email: "bob@example.com",
					emailVerified: true,
					role: "admin",
					banned: true,
					createdAt: new Date("2026-02-01T00:00:00Z"),
				},
				{
					id: "u-carol",
					name: "carol",
					email: "carol@example.org",
					emailVerified: true,
					createdAt: new Date("2026-03-01T00:00:00Z"),
				},
			]);
		await db
			.client()
			.insert(schema.sessions)
			.values([
				{
					id: "session-alice",
					userId: "u-alice",
					token: "token-alice",
					expiresAt: new Date("2030-01-01T00:00:00Z"),
					updatedAt: new Date("2026-01-05T00:00:00Z"),
				},
				{
					id: "session-carol",
					userId: "u-carol",
					token: "token-carol",
					expiresAt: new Date("2030-01-01T00:00:00Z"),
					updatedAt: new Date("2026-03-05T00:00:00Z"),
				},
			]);
	}

	test("q searches both the name and the email column", async () => {
		await seedUsers();

		expect(sortedIdsOf(await list("/admin/users?q=alice"))).toEqual(["u-alice"]);
		expect(sortedIdsOf(await list("/admin/users?q=example.org"))).toEqual(["u-carol"]);
	});

	test("role and status narrow the account list", async () => {
		await seedUsers();

		expect(sortedIdsOf(await list("/admin/users?role=admin"))).toEqual(["admin-1", "u-bob"]);
		expect(sortedIdsOf(await list("/admin/users?status=blocked"))).toEqual(["u-bob"]);
		expect(sortedIdsOf(await list("/admin/users?status=active"))).toEqual(["admin-1", "u-alice", "u-carol"]);
	});

	test("created and last-active ranges use one SQL predicate for the page and its total", async () => {
		await seedUsers();

		const created = await list("/admin/users?createdFrom=2026-02-01T00:00:00Z&createdTo=2026-02-28T00:00:00Z&limit=1");
		expect(idsOf(created)).toEqual(["u-bob"]);
		expect(created.total).toBe(1);

		const active = await list("/admin/users?lastActiveFrom=2026-03-01T00:00:00Z");
		expect(sortedIdsOf(active)).toEqual(["u-carol"]);
		expect((await list("/admin/users?lastActiveTo=2026-02-01T00:00:00Z")).total).toBe(1);
	});

	test("sortBy and sortOrder apply name, creation and derived last-active order", async () => {
		await seedUsers();

		const byName = await list("/admin/users?sortBy=name&sortOrder=asc");
		expect(byName.data.map((row) => row.name)).toEqual(["admin-1", "alice", "bob", "carol"]);
		expect(idsOf(await list("/admin/users?sortBy=createdAt&sortOrder=asc"))).toEqual(["u-alice", "u-bob", "u-carol", "admin-1"]);
		expect(idsOf(await list("/admin/users?sortBy=lastActiveAt&sortOrder=asc"))).toEqual(["admin-1", "u-bob", "u-alice", "u-carol"]);
	});

	test("fields projects user rows and an out-of-range page stays empty", async () => {
		await seedUsers();

		const projected = await list("/admin/users?fields=id,role&q=alice");
		expect(projected.data).toEqual([{ id: "u-alice", role: "user" }]);

		const full = await list("/admin/users?q=alice");
		expect(full.data).toEqual([
			expect.objectContaining({ id: "u-alice", email: "alice@example.com", role: "user", banned: false, twoFactorEnabled: false }),
		]);

		const empty = await list("/admin/users?q=alice&page=2&limit=1");
		expect(empty.data).toEqual([]);
		expect(empty.total).toBe(1);
	});

	test("the user list rejects invalid dates, inverted ranges and unknown statuses", async () => {
		await seedUsers();

		expect((await app.handle(new Request("http://localhost/admin/users?createdFrom=nope", { headers: adminHeaders }))).status).toBe(400);
		const inverted = await app.handle(
			new Request("http://localhost/admin/users?createdFrom=2026-03-01T00:00:00Z&createdTo=2026-01-01T00:00:00Z", {
				headers: adminHeaders,
			}),
		);
		expect(inverted.status).toBe(400);
		expect(await inverted.json()).toMatchObject({ code: "validation.invalid_date_range" });
		expect((await app.handle(new Request("http://localhost/admin/users?status=blockaded", { headers: adminHeaders }))).status).toBe(400);
	});
});

async function seedJobs(): Promise<void> {
	await signInAs("admin");
	await db
		.client()
		.insert(schema.workerJobs)
		.values([
			{
				id: "job-a",
				workerId: "image-processing",
				data: "{}",
				status: "pending",
				dedupeKey: "alpha",
				referenceType: "metadata",
				referenceId: "ref-1",
				runAt: new Date(0),
				createdAt: new Date("2026-01-01T00:00:00Z"),
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			},
			{
				id: "job-b",
				workerId: "library-scan",
				data: "{}",
				status: "completed",
				dedupeKey: "beta",
				referenceType: "metadata",
				referenceId: "ref-2",
				runAt: new Date(0),
				createdAt: new Date("2026-02-01T00:00:00Z"),
				updatedAt: new Date("2026-02-05T00:00:00Z"),
			},
			{
				id: "job-c",
				workerId: "image-processing",
				data: "{}",
				status: "failed",
				dedupeKey: "gamma",
				runAt: new Date(0),
				error: "boom",
				result: JSON.stringify({
					code: "scan.failed",
					params: { entityId: "ref-2" },
					jobType: "image-processing",
					jobId: "job-c",
					attempts: 2,
					labelKey: "scan.failed",
				}),
				createdAt: new Date("2026-03-01T00:00:00Z"),
				updatedAt: new Date("2026-03-02T00:00:00Z"),
			},
		]);
}

describe("admin worker jobs list query contract", () => {
	test("workerId accepts a single value, repeated keys and a comma-separated list", async () => {
		await seedJobs();

		expect(sortedIdsOf(await list("/admin/jobs?workerId=image-processing"))).toEqual(["job-a", "job-c"]);
		expect(sortedIdsOf(await list("/admin/jobs?workerId=image-processing&workerId=library-scan"))).toEqual(["job-a", "job-b", "job-c"]);
		expect(sortedIdsOf(await list("/admin/jobs?workerId=image-processing,library-scan"))).toEqual(["job-a", "job-b", "job-c"]);
	});

	test("status and q narrow the job list and the status value is validated", async () => {
		await seedJobs();

		const failed = await list("/admin/jobs?status=failed&limit=1");
		expect(idsOf(failed)).toEqual(["job-c"]);
		expect(failed.total).toBe(1);
		expect(idsOf(await list("/admin/jobs?q=alpha"))).toEqual(["job-a"]);
		expect(idsOf(await list("/admin/jobs?q=ref-2"))).toEqual(["job-b"]);
		expect(idsOf(await list("/admin/jobs?q=boom"))).toEqual(["job-c"]);
		expect((await app.handle(new Request("http://localhost/admin/jobs?status=done", { headers: adminHeaders }))).status).toBe(400);
	});

	test("created range and sort keys order the jobs without post-filtering", async () => {
		await seedJobs();

		expect(idsOf(await list("/admin/jobs?createdFrom=2026-02-01T00:00:00Z&createdTo=2026-02-28T00:00:00Z"))).toEqual(["job-b"]);
		expect(idsOf(await list("/admin/jobs?sortBy=createdAt&sortOrder=asc"))).toEqual(["job-a", "job-b", "job-c"]);
		expect(idsOf(await list("/admin/jobs?sortBy=status&sortOrder=asc"))).toEqual(["job-b", "job-c", "job-a"]);
		expect(idsOf(await list("/admin/jobs?sortBy=updatedAt&sortOrder=desc"))).toEqual(["job-c", "job-b", "job-a"]);
	});

	test("fields projects worker job rows", async () => {
		await seedJobs();

		const projected = await list("/admin/jobs?fields=id,status&sortBy=createdAt&sortOrder=asc");
		expect(projected.data).toEqual([
			{ id: "job-a", status: "pending" },
			{ id: "job-b", status: "completed" },
			{ id: "job-c", status: "failed" },
		]);

		const full = await list("/admin/jobs?sortBy=createdAt&sortOrder=asc");
		expect(full.data[0]).toMatchObject({ id: "job-a", status: "pending", workerId: "image-processing", maxAttempts: 3 });
	});

	test("the job list rejects an inverted created range", async () => {
		await seedJobs();

		const response = await app.handle(
			new Request("http://localhost/admin/jobs?createdFrom=2026-03-01T00:00:00Z&createdTo=2026-01-01T00:00:00Z", {
				headers: adminHeaders,
			}),
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "validation.invalid_date_range" });
	});
});

describe("admin worker job failure details", () => {
	test("worker job list and detail expose the safe failure details of a failed job", async () => {
		await seedJobs();
		const expectedFailure = {
			code: "scan.failed",
			params: { entityId: "ref-2" },
			jobType: "image-processing",
			jobId: "job-c",
			attempts: 2,
			labelKey: "scan.failed",
		};

		const listed = await list("/admin/jobs?status=failed");
		expect(listed.data[0]).toMatchObject({ id: "job-c", failure: expectedFailure });

		const response = await app.handle(new Request("http://localhost/admin/jobs/job-c", { headers: adminHeaders }));
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ id: "job-c", failure: expectedFailure });
	});
});

describe("admin audit list query contract", () => {
	async function seedAudit(): Promise<void> {
		await signInAs("admin");
		await db
			.client()
			.insert(schema.users)
			.values([
				{ id: "actor-a", name: "actor-a", email: "actor-a@example.com", emailVerified: true },
				{ id: "actor-b", name: "actor-b", email: "actor-b@example.com", emailVerified: true },
			]);
		await db
			.client()
			.insert(schema.adminAuditLogs)
			.values([
				{
					id: "audit-1",
					action: "create",
					resourceType: "user",
					resourceId: "res-1",
					summary: "created alpha",
					actorUserId: "actor-a",
					createdAt: new Date("2026-01-01T00:00:00Z"),
				},
				{
					id: "audit-2",
					action: "update",
					resourceType: "worker",
					resourceId: "res-2",
					summary: "updated beta",
					actorUserId: "actor-b",
					createdAt: new Date("2026-02-01T00:00:00Z"),
				},
				{
					id: "audit-3",
					action: "delete",
					resourceType: "user",
					resourceId: "res-3",
					summary: "deleted gamma",
					actorUserId: "actor-a",
					createdAt: new Date("2026-03-01T00:00:00Z"),
				},
			]);
	}

	test("action, resourceType and actor list narrow the audit trail", async () => {
		await seedAudit();

		const created = await list("/admin/audit?action=create&limit=1");
		expect(idsOf(created)).toEqual(["audit-1"]);
		expect(created.total).toBe(1);
		expect(idsOf(await list("/admin/audit?resourceType=worker"))).toEqual(["audit-2"]);
		expect(sortedIdsOf(await list("/admin/audit?actorUserId=actor-a"))).toEqual(["audit-1", "audit-3"]);
		expect(sortedIdsOf(await list("/admin/audit?actorUserId=actor-a&actorUserId=actor-b"))).toEqual(["audit-1", "audit-2", "audit-3"]);
	});

	test("q searches the resource id and summary of an audit entry", async () => {
		await seedAudit();

		expect(idsOf(await list("/admin/audit?q=beta"))).toEqual(["audit-2"]);
		expect(idsOf(await list("/admin/audit?q=res-3"))).toEqual(["audit-3"]);
	});

	test("date bounds and sortOrder apply to the audit createdAt column", async () => {
		await seedAudit();

		expect(idsOf(await list("/admin/audit?from=2026-02-01T00:00:00Z&to=2026-02-28T00:00:00Z"))).toEqual(["audit-2"]);
		expect(idsOf(await list("/admin/audit?sortBy=createdAt&sortOrder=asc"))).toEqual(["audit-1", "audit-2", "audit-3"]);
		expect(idsOf(await list("/admin/audit?sortBy=createdAt&sortOrder=desc"))).toEqual(["audit-3", "audit-2", "audit-1"]);
	});

	test("fields projects audit rows and invalid filters are refused", async () => {
		await seedAudit();

		const projected = await list("/admin/audit?fields=id,action&sortBy=createdAt&sortOrder=asc");
		expect(projected.data).toEqual([
			{ id: "audit-1", action: "create" },
			{ id: "audit-2", action: "update" },
			{ id: "audit-3", action: "delete" },
		]);
		const full = await list("/admin/audit?sortBy=createdAt&sortOrder=asc");
		expect(full.data[0]).toMatchObject({ id: "audit-1", action: "create", resourceType: "user", summary: "created alpha" });
		expect((await app.handle(new Request("http://localhost/admin/audit?action=rename", { headers: adminHeaders }))).status).toBe(400);
		expect((await app.handle(new Request("http://localhost/admin/audit?from=nope", { headers: adminHeaders }))).status).toBe(400);
		const inverted = await app.handle(
			new Request("http://localhost/admin/audit?from=2026-03-01T00:00:00Z&to=2026-01-01T00:00:00Z", { headers: adminHeaders }),
		);
		expect(inverted.status).toBe(400);
		expect(await inverted.json()).toMatchObject({ code: "validation.invalid_date_range" });
	});
});

describe("admin logs list query contract", () => {
	let logsDir: string;
	let originalLogsPath: string;

	beforeEach(async () => {
		await signInAs("admin");
		originalLogsPath = serverConfig.paths.logs;
		logsDir = await mkdtemp(join(tmpdir(), "rv-admin-logs-route-"));
		serverConfig.paths.logs = logsDir;
		const line = (level: number, time: string, module: string, msg: string) =>
			JSON.stringify({ level, time: Date.parse(time), module, msg });
		await writeFile(
			join(logsDir, "reelvault.log"),
			`${[
				line(30, "2026-10-01T10:00:00Z", "Scanner", "scan started"),
				line(40, "2026-10-02T10:00:00Z", "Scanner", "scan finished"),
				line(50, "2026-10-03T10:00:00Z", "Downloader", "download failed"),
			].join("\n")}\n`,
		);
	});

	afterEach(async () => {
		serverConfig.paths.logs = originalLogsPath;
		await removeTree(logsDir);
	});

	const messagesOf = async (query: string): Promise<unknown[]> =>
		(await list(`/admin/logs?fileId=reelvault.log&${query}`)).data.map((row) => row.msg);

	test("level, module, exclude and q apply to the bounded tail", async () => {
		expect(await messagesOf("level=error")).toEqual(["download failed"]);
		expect(await messagesOf("module=scanner")).toEqual(["scan finished", "scan started"]);
		expect(await messagesOf("exclude=warn")).toEqual(["download failed", "scan started"]);
		expect(await messagesOf("q=download")).toEqual(["download failed"]);
	});

	test("from and to bound the log window and fields project each line", async () => {
		expect(await messagesOf("from=2026-10-02T00:00:00Z&to=2026-10-02T23:59:59Z")).toEqual(["scan finished"]);
		const projected = await list("/admin/logs?fileId=reelvault.log&fields=msg,levelName&level=error");
		expect(projected.data).toEqual([{ msg: "download failed", levelName: "error" }]);
		const full = await list("/admin/logs?fileId=reelvault.log&level=error");
		expect(full.data[0]).toMatchObject({
			msg: "download failed",
			levelName: "error",
			module: "Downloader",
			time: Date.parse("2026-10-03T10:00:00Z"),
		});
	});

	test("the log list validates dates and rejects an inverted window", async () => {
		expect((await app.handle(new Request("http://localhost/admin/logs?from=nope", { headers: adminHeaders }))).status).toBe(400);
		const inverted = await app.handle(
			new Request("http://localhost/admin/logs?from=2026-10-03T00:00:00Z&to=2026-10-01T00:00:00Z", { headers: adminHeaders }),
		);
		expect(inverted.status).toBe(400);
		expect(await inverted.json()).toMatchObject({ code: "validation.invalid_date_range" });
	});
});

describe("admin download jobs list query contract", () => {
	async function seedDownloads(): Promise<void> {
		await signInAs("admin");
		const client = db.client();
		await client.insert(schema.users).values([
			{ id: "dl-user-1", name: "dl-user-1", email: "dl-user-1@example.com", emailVerified: true },
			{ id: "dl-user-2", name: "dl-user-2", email: "dl-user-2@example.com", emailVerified: true },
		]);
		await client.insert(schema.profiles).values([
			{ id: "dl-profile-1", userId: "dl-user-1", name: "dl-profile-1" },
			{ id: "dl-profile-2", userId: "dl-user-2", name: "dl-profile-2" },
		]);
		const mediaFileId = await insertMovieMediaFile(client, "/media/dl.mkv");
		await client.insert(schema.downloads).values([
			{
				id: "dl-1",
				profileId: "dl-profile-1",
				mediaFileId,
				status: "pending",
				fileName: "alpha.mkv",
				createdAt: new Date("2026-01-01T00:00:00Z"),
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			},
			{
				id: "dl-2",
				profileId: "dl-profile-1",
				mediaFileId,
				status: "completed",
				fileName: "beta.mkv",
				createdAt: new Date("2026-02-01T00:00:00Z"),
				updatedAt: new Date("2026-02-05T00:00:00Z"),
			},
			{
				id: "dl-3",
				profileId: "dl-profile-2",
				mediaFileId,
				status: "cancelled",
				fileName: "gamma.mkv",
				errorText: "boom",
				createdAt: new Date("2026-03-01T00:00:00Z"),
				updatedAt: new Date("2026-03-02T00:00:00Z"),
			},
		]);
	}

	test("status, profileId and q narrow the download queue", async () => {
		await seedDownloads();

		const completed = await list("/admin/downloads?status=completed&limit=1");
		expect(idsOf(completed)).toEqual(["dl-2"]);
		expect(completed.total).toBe(1);
		expect(sortedIdsOf(await list("/admin/downloads?profileId=dl-profile-1"))).toEqual(["dl-1", "dl-2"]);
		expect(sortedIdsOf(await list("/admin/downloads?profileId=dl-profile-1&profileId=dl-profile-2"))).toEqual(["dl-1", "dl-2", "dl-3"]);
		expect(idsOf(await list("/admin/downloads?q=beta"))).toEqual(["dl-2"]);
		expect(idsOf(await list("/admin/downloads?q=boom"))).toEqual(["dl-3"]);
	});

	test("date bounds and sort keys order the download queue", async () => {
		await seedDownloads();

		expect(idsOf(await list("/admin/downloads?from=2026-02-01T00:00:00Z&to=2026-02-28T00:00:00Z"))).toEqual(["dl-2"]);
		expect(idsOf(await list("/admin/downloads?sortBy=createdAt&sortOrder=asc"))).toEqual(["dl-1", "dl-2", "dl-3"]);
		expect(idsOf(await list("/admin/downloads?sortBy=status&sortOrder=asc"))).toEqual(["dl-3", "dl-2", "dl-1"]);
		expect(idsOf(await list("/admin/downloads?sortBy=updatedAt&sortOrder=desc"))).toEqual(["dl-3", "dl-2", "dl-1"]);
	});

	test("status counters exclude their own filter and fields projects the jobs", async () => {
		await seedDownloads();

		const scoped = await list("/admin/downloads?q=alpha&status=pending");
		expect(scoped.counts).toEqual({ pending: 1, processing: 0, completed: 0, failed: 0, cancelled: 0 });

		const projected = await list("/admin/downloads?fields=id,status&sortBy=createdAt&sortOrder=asc");
		expect(projected.data).toEqual([
			{ id: "dl-1", status: "pending" },
			{ id: "dl-2", status: "completed" },
			{ id: "dl-3", status: "cancelled" },
		]);
		const full = await list("/admin/downloads?sortBy=createdAt&sortOrder=asc");
		expect(full.data[0]).toMatchObject({ id: "dl-1", status: "pending", fileName: "alpha.mkv", profileId: "dl-profile-1" });
	});

	test("the download list rejects invalid dates, ranges and statuses", async () => {
		await seedDownloads();

		expect((await app.handle(new Request("http://localhost/admin/downloads?from=nope", { headers: adminHeaders }))).status).toBe(400);
		expect((await app.handle(new Request("http://localhost/admin/downloads?status=queued", { headers: adminHeaders }))).status).toBe(400);
		const inverted = await app.handle(
			new Request("http://localhost/admin/downloads?from=2026-03-01T00:00:00Z&to=2026-01-01T00:00:00Z", {
				headers: adminHeaders,
			}),
		);
		expect(inverted.status).toBe(400);
		expect(await inverted.json()).toMatchObject({ code: "validation.invalid_date_range" });
	});
});

const PLUGIN_ID = "org.example.by-id-route";
const manifest: PluginManifest = {
	id: PLUGIN_ID,
	name: "By-id route fixture",
	version: "1.0.0",
	entry: "./index.mjs",
	capabilities: ["eventHandler"],
	apiVersion: 2,
	permissions: [{ name: "eventHandler", reason: "observe library events" }],
	contributes: {
		routes: [{ method: "GET", path: "/status", access: "user" }],
	},
};

interface PluginByIdBody {
	id: string;
	name: string;
	state: string;
	actions?: Record<string, { allowed: boolean; code?: string }>;
	contributions?: Record<string, unknown>;
	config?: { id: string; name: string; version: string; config: Record<string, unknown>; fields: unknown[] };
	grant?: {
		pluginId: string;
		apiVersion: number;
		capabilities: string[];
		permissions: Array<{ name: string; reason: string }>;
		status: string;
		grant: unknown;
		actions: Record<string, { allowed: boolean; code?: string }>;
	};
}

async function seedPlugin(): Promise<void> {
	await signInAs("admin");
	stubs.push(
		stubMethod(pluginManager, "getStatus", () => [
			{
				id: PLUGIN_ID,
				name: "By-id route fixture",
				version: "1.0.0",
				state: "enabled" as const,
				providers: 1,
				subtitleProviders: 0,
				jobs: 0,
			},
		]),
		stubMethod(pluginManager, "getPackageDetails", async () => ({ capabilities: ["eventHandler"] })),
		stubMethod(pluginManager, "getManifest", async () => manifest),
		stubMethod(pluginManager, "getPluginConfigDetails", async () => ({
			id: PLUGIN_ID,
			name: "By-id route fixture",
			version: "1.0.0",
			config: { theme: "dark" },
			fields: [{ name: "theme", type: "string" as const, label: "Theme" }],
		})),
		stubMethod(pluginManager, "getDeclaredConsent", async () => consentFromManifest(manifest)),
	);
}

function pluginRequest(query = ""): Request {
	return new Request(`http://localhost/admin/plugins/${PLUGIN_ID}${query}`, { headers: { authorization: "Bearer admin" } });
}

test("a plugin answers exactly its core row without contributions, config or grant", async () => {
	await seedPlugin();

	const response = await app.handle(pluginRequest());
	const body = (await response.json()) as PluginByIdBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe(
		"actions,capabilities,id,jobs,name,providers,reloadCount,restartRecommended,state,subtitleProviders,updateAvailable,version",
	);
	expect(body.id).toBe(PLUGIN_ID);
	expect(body.name).toBe("By-id route fixture");
	expect(body.state).toBe("enabled");
	expect(body.actions).toEqual({
		install: { allowed: true },
		edit: { allowed: true },
		manage: { allowed: true },
		delete: { allowed: true },
	});
});

test("include=contributions adds only what the plugin contributes, as the contributions route reports it", async () => {
	await seedPlugin();

	const response = await app.handle(pluginRequest("?include=contributions"));
	const body = (await response.json()) as PluginByIdBody;

	expect(response.status).toBe(200);
	expect(body.contributions).toEqual({
		declared: {
			routes: [{ method: "GET", path: "/status", access: "user" }],
			events: [],
			jobs: [],
			operations: [],
			providers: [],
			services: [],
			hooks: [],
			accessPolicies: [],
		},
		runtime: { routes: [], events: [], jobs: [], operations: [], providers: [], services: [], hooks: [], accessPolicies: [] },
		quotas: { usage: { storageBytes: 0, httpRequests: 0 } },
	});
	expect(body).not.toHaveProperty("config");
	expect(body).not.toHaveProperty("grant");
});

test("include=config adds only the plugin's redacted configuration details", async () => {
	await seedPlugin();

	const response = await app.handle(pluginRequest("?include=config"));
	const body = (await response.json()) as PluginByIdBody;

	expect(response.status).toBe(200);
	expect(body.config).toEqual({
		id: PLUGIN_ID,
		name: "By-id route fixture",
		version: "1.0.0",
		config: { theme: "dark" },
		fields: [{ name: "theme", type: "string", label: "Theme" }],
	});
	expect(body).not.toHaveProperty("contributions");
	expect(body).not.toHaveProperty("grant");
});

test("include=grant adds only the plugin's consent view, as the grant route reports it", async () => {
	await seedPlugin();

	const response = await app.handle(pluginRequest("?include=grant"));
	const body = (await response.json()) as PluginByIdBody;

	expect(response.status).toBe(200);
	expect(body.grant?.pluginId).toBe(PLUGIN_ID);
	expect(body.grant?.apiVersion).toBe(2);
	expect(body.grant?.capabilities).toEqual(["eventHandler"]);
	expect(body.grant?.permissions).toEqual([{ name: "eventHandler", reason: "observe library events" }]);
	expect(body.grant?.status).toBe("consent_required");
	expect(body.grant?.grant).toBeNull();
	expect(body.grant?.actions).toEqual({
		approve: { allowed: true },
		revoke: { allowed: false, code: "plugin.consent_not_granted" },
	});
	expect(body).not.toHaveProperty("contributions");
	expect(body).not.toHaveProperty("config");
});

test("an unknown include name is refused with validation.invalid_include", async () => {
	await seedPlugin();

	const response = await app.handle(pluginRequest("?include=secrets"));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});

const TARGET_USER_ID = "target-user";

interface UserByIdBody {
	id: string;
	email: string;
	activeSessionCount: number;
	profiles?: Array<{
		id: string;
		userId: string;
		name: string;
		avatarUrl: string | null;
		hasPin: boolean;
	}>;
	sessions?: {
		total: number;
		data: Array<{ id: string; ipAddress: string | null; userAgent: string | null }>;
	};
}

const USER_CORE_KEYS =
	"actions,activeSessionCount,banExpires,banReason,banned,createdAt,email,id,lastActiveAt,name,role,sessionIdleSeconds,sessionLifetimeSeconds,twoFactorEnabled,updatedAt";

async function seedTargetUser(): Promise<void> {
	await signInAs("admin");
	await insertUsers(db.client(), { id: TARGET_USER_ID, name: "Target", email: "target@example.com", emailVerified: true });
	await insertProfiles(db.client(), {
		id: "target-profile",
		userId: TARGET_USER_ID,
		name: "Main",
		avatarUrl: "https://example.com/main.png",
	});
	await insertSessions(db.client(), {
		id: "target-session",
		userId: TARGET_USER_ID,
		token: "target-token",
		ipAddress: "203.0.113.7",
		userAgent: "test-agent",
		expiresAt: new Date("2027-01-01T00:00:00Z"),
	});
}

function userRequest(query = ""): Request {
	return new Request(`http://localhost/admin/users/${TARGET_USER_ID}${query}`, { headers: { authorization: "Bearer admin" } });
}

test("a user answers exactly its core row without profiles or sessions", async () => {
	await seedTargetUser();

	const response = await app.handle(userRequest());
	const body = (await response.json()) as UserByIdBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe(USER_CORE_KEYS);
	expect(body.id).toBe(TARGET_USER_ID);
	expect(body.email).toBe("target@example.com");
	expect(body.activeSessionCount).toBe(1);
});

test("include=profiles adds only the user's profiles, as the profiles route reports them", async () => {
	await seedTargetUser();

	const response = await app.handle(userRequest("?include=profiles"));
	const body = (await response.json()) as UserByIdBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe(
		"actions,activeSessionCount,banExpires,banReason,banned,createdAt,email,id,lastActiveAt,name,profiles,role,sessionIdleSeconds,sessionLifetimeSeconds,twoFactorEnabled,updatedAt",
	);
	expect(body.profiles).toHaveLength(1);
	expect(body.profiles?.[0]?.id).toBe("target-profile");
	expect(body.profiles?.[0]?.userId).toBe(TARGET_USER_ID);
	expect(body.profiles?.[0]?.name).toBe("Main");
	expect(body.profiles?.[0]?.avatarUrl).toBe("https://example.com/main.png");
	expect(body.profiles?.[0]?.hasPin).toBe(false);
	expect(
		Object.keys(body.profiles?.[0] ?? {})
			.toSorted()
			.join(","),
	).toBe("avatarUrl,createdAt,hasPin,id,name,policyId,updatedAt,userId");
	expect(body).not.toHaveProperty("sessions");
});

test("include=sessions adds only the first page of the user's active sessions", async () => {
	await seedTargetUser();

	const response = await app.handle(userRequest("?include=sessions"));
	const body = (await response.json()) as UserByIdBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe(
		"actions,activeSessionCount,banExpires,banReason,banned,createdAt,email,id,lastActiveAt,name,role,sessionIdleSeconds,sessionLifetimeSeconds,sessions,twoFactorEnabled,updatedAt",
	);
	expect(body.sessions?.total).toBe(1);
	expect(body.sessions?.data).toHaveLength(1);
	expect(body.sessions?.data[0]?.id).toBe("target-session");
	expect(body.sessions?.data[0]?.ipAddress).toBe("203.0.113.7");
	expect(body.sessions?.data[0]?.userAgent).toBe("test-agent");
	expect(body).not.toHaveProperty("profiles");
});

test("an unknown user include name is refused with validation.invalid_include", async () => {
	await seedTargetUser();

	const response = await app.handle(userRequest("?include=secrets"));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});
