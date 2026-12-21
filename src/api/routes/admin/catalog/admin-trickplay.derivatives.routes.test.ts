import { afterEach, describe, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminTrickplayRoutes } from "./admin-trickplay.routes";

const db = useTestDatabase();
const app = new Elysia().use(domainErrorsMiddleware).use(adminTrickplayRoutes);
const stubs: MethodStub[] = [];

async function signInAsAdmin(): Promise<void> {
	await db.client().insert(schema.users).values({
		id: "admin-derivatives",
		name: "admin-derivatives",
		email: "admin-derivatives@example.com",
		emailVerified: true,
		role: "admin",
	});
	stubs.push(
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "admin-derivatives",
				name: "admin-derivatives",
				email: "admin-derivatives@example.com",
				emailVerified: true,
				role: "admin" as const,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: { id: "session-derivatives" },
		})),
	);
}

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

describe("admin derivatives routes", () => {
	test("rejects anonymous callers", async () => {
		const response = await app.handle(new Request("http://localhost/derivatives", { headers: { authorization: "Bearer admin" } }));
		expect(response.status).toBe(401);
	});

	test("reports trickplay storage for administrators", async () => {
		await signInAsAdmin();

		const response = await app.handle(new Request("http://localhost/derivatives", { headers: { authorization: "Bearer admin" } }));

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			trickplay: { generations: expect.any(Number), orphanDirectories: expect.any(Number) },
		});
	});

	test("a dry-run migration returns per-item results without moving anything", async () => {
		await signInAsAdmin();

		const response = await app.handle(
			new Request("http://localhost/derivatives/trickplay/bulk-migrate", {
				method: "POST",
				headers: { authorization: "Bearer admin", "content-type": "application/json" },
				body: JSON.stringify({ to: "sidecar", dryRun: true }),
			}),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ to: "sidecar", dryRun: true, results: [], summary: { ok: 0, failed: 0, skipped: 0 } });
	});

	test("orphan cleanup previews by default", async () => {
		await signInAsAdmin();

		const response = await app.handle(
			new Request("http://localhost/derivatives/trickplay/orphans/bulk-delete", {
				method: "POST",
				headers: { authorization: "Bearer admin", "content-type": "application/json" },
				body: "{}",
			}),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ dryRun: true, deleted: 0 });
	});
});
