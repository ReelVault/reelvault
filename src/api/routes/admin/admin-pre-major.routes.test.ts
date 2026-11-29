import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/rate-limit.middleware";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { preMajorChecklistService } from "@/services/admin/pre-major-checklist.service";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { adminPreMajorRoutes } from "./admin-pre-major.routes";

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminPreMajorRoutes);
const stubs: MethodStub[] = [];

beforeEach(() => clearRateLimitBuckets());

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

async function signInAs(role: "admin" | "user"): Promise<"pre-major-admin" | "pre-major-user"> {
	const id = role === "admin" ? "pre-major-admin" : "pre-major-user";
	await db
		.client()
		.insert(schema.users)
		.values({ id, name: id, email: `${id}@example.com`, emailVerified: true, role });
	const user = {
		id,
		name: id,
		email: `${id}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		role,
		banned: false,
	};
	stubs.push(stubMethod(auth.api, "getSession", async () => ({ user, session: { id: "session-1" } })));

	return id;
}

test("the pre-major checklist refuses an anonymous caller", async () => {
	const response = await app.handle(new Request("http://localhost/admin/pre-major-checklist"));

	expect(response.status).toBe(401);
});

test("the pre-major checklist refuses a signed-in non-admin", async () => {
	const id = await signInAs("user");

	const response = await app.handle(
		new Request("http://localhost/admin/pre-major-checklist", { headers: { authorization: `Bearer ${id}` } }),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.admin_required" });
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
		new Request("http://localhost/admin/pre-major-checklist", { headers: { authorization: `Bearer ${id}` } }),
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
