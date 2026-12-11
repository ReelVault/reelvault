import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { METADATA_ORPHAN_PURGE_WORKER_ID, metadataOrphanPurgeWorker } from "@/workers/definitions/metadata/metadata-orphan-purge.worker";
import { workerService } from "@/workers/worker.service";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertWorkerJobs, insertWorkerOperations } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminWorkersRoutes } from "./admin-workers.routes";

const ADMIN_HEADERS = { authorization: "Bearer admin", "content-type": "application/json" };
const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminWorkersRoutes);
const stubs: MethodStub[] = [];

function post(path: string, body: unknown): Request {
	return new Request(`http://localhost/admin${path}`, { method: "POST", headers: ADMIN_HEADERS, body: JSON.stringify(body) });
}

beforeEach(async () => {
	workerService.registry.register(metadataOrphanPurgeWorker);
	await db.client().insert(schema.users).values({
		id: "workers-admin",
		name: "workers-admin",
		email: "workers-admin@example.com",
		emailVerified: true,
		role: "admin",
	});
	stubs.push(
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "workers-admin",
				name: "workers-admin",
				email: "workers-admin@example.com",
				emailVerified: true,
				role: "admin" as const,
				banned: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: { id: "session-workers-admin" },
		})),
	);
	await insertWorkerJobs(db.client(), [
		{ id: "pending-1", workerId: METADATA_ORPHAN_PURGE_WORKER_ID, status: "pending", data: "{}", runAt: new Date() },
		{ id: "pending-2", workerId: METADATA_ORPHAN_PURGE_WORKER_ID, status: "pending", data: "{}", runAt: new Date() },
	]);
	await insertWorkerOperations(db.client(), { id: "op-1", type: "test", status: "running" });
});

afterEach(() => {
	workerService.registry.unregister(metadataOrphanPurgeWorker.id);
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

test("a cancel-all preview counts pending jobs per worker and leaves them queued", async () => {
	const response = await app.handle(post("/workers/cancel-all", { dryRun: true }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		success: true,
		dryRun: true,
		cancelledCount: 2,
		byWorker: [{ workerId: METADATA_ORPHAN_PURGE_WORKER_ID, count: 2 }],
	});
	const jobs = await db.client().select({ status: schema.workerJobs.status }).from(schema.workerJobs);
	expect(jobs.map((job) => job.status)).toEqual(["pending", "pending"]);
});

test("a real cancel-all cancels the jobs the preview counted", async () => {
	const response = await app.handle(post("/workers/cancel-all", { dryRun: false }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ success: true, dryRun: false, cancelledCount: 2 });
	const jobs = await db.client().select({ status: schema.workerJobs.status }).from(schema.workerJobs);
	expect(jobs.map((job) => job.status)).toEqual(["cancelled", "cancelled"]);
});

test("a cancel-all operations preview leaves the active operation running", async () => {
	const response = await app.handle(post("/workers/operations/cancel-all", { dryRun: true }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ success: true, dryRun: true, cancelledCount: 1 });
	const operations = await db.client().select({ status: schema.workerOperations.status }).from(schema.workerOperations);
	expect(operations.map((operation) => operation.status)).toEqual(["running"]);
});

test("a real operations cancel-all stops the operation the preview counted", async () => {
	const response = await app.handle(post("/workers/operations/cancel-all", { dryRun: false }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ success: true, dryRun: false, cancelledCount: 1 });
	const operations = await db.client().select({ status: schema.workerOperations.status }).from(schema.workerOperations);
	expect(operations.map((operation) => operation.status)).toEqual(["cancelled"]);
});
