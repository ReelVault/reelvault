import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { safeParseJson } from "@/utils/text/json.utils";
import { metadataOrphanPurgeWorker } from "@/workers/definitions/metadata/metadata-orphan-purge.worker";
import { workerService } from "@/workers/worker.service";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMetadata, insertUsers, selectMetadata } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminMetadataRoutes } from "./admin-metadata.routes";

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminMetadataRoutes);
const stubs: Array<{ restore(): void }> = [];
const NOW = Date.parse("2026-01-01T12:00:00.000Z");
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
