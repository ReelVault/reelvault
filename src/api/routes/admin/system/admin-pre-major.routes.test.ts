import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { adminStatusRoutes } from "@/api/routes/admin/system/admin-status.routes";
import { preMajorChecklistService } from "@/services/admin/release/pre-major-checklist.service";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminStatusRoutes);
const stubs: MethodStub[] = [];

beforeEach(() => clearRateLimitBuckets());

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

async function signInAs(role: "admin" | "user"): Promise<"pre-major-admin" | "pre-major-user"> {
	const id = role === "admin" ? "pre-major-admin" : "pre-major-user";
	await insertUsers(db.client(), { id, name: id, email: `${id}@example.com`, emailVerified: true, role });
	stubs.push(stubSignedInSession(id, role));

	return id;
}

test("the pre-major checklist refuses an anonymous caller", async () => {
	const response = await app.handle(new Request("http://localhost/admin/system/upgrade-readiness"));

	expect(response.status).toBe(401);
});

test("the pre-major checklist returns stable codes and the server-computed ready flag", async () => {
	const id = await signInAs("admin");
	stubs.push(
		stubMethod(preMajorChecklistService, "getChecklist", async () => ({
			ready: false,
			blockingReasons: ["active_streams"],
			items: {
				backup: {
					code: "backup",
					status: "ok",
					details: { lastVerifiedAt: "2026-06-01T11:00:00.000Z", ageHours: 1, maxAgeHours: 168, validBackups: 1 },
				},
				activeStreams: { code: "active_streams", status: "blocked", details: { count: 2 } },
				pendingMigrations: { code: "pending_migrations", status: "ok", details: { count: 0 } },
				watchedHistory: { code: "watched_history", status: "ok", details: { count: 5 } },
				counts: { code: "counts", status: "ok", details: { libraries: 1, mediaFiles: 3, titles: 2 } },
				diskSpace: { code: "disk_space", status: "ok", details: null },
			},
		})),
	);

	const response = await app.handle(
		new Request("http://localhost/admin/system/upgrade-readiness", { headers: { authorization: `Bearer ${id}` } }),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		ready: false,
		blockingReasons: ["active_streams"],
		items: {
			backup: {
				code: "backup",
				status: "ok",
				details: { lastVerifiedAt: "2026-06-01T11:00:00.000Z", ageHours: 1, maxAgeHours: 168, validBackups: 1 },
			},
			activeStreams: { code: "active_streams", status: "blocked", details: { count: 2 } },
			pendingMigrations: { code: "pending_migrations", status: "ok", details: { count: 0 } },
			watchedHistory: { code: "watched_history", status: "ok", details: { count: 5 } },
			counts: { code: "counts", status: "ok", details: { libraries: 1, mediaFiles: 3, titles: 2 } },
			diskSpace: { code: "disk_space", status: "ok", details: null },
		},
	});
});
