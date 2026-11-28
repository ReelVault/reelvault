import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { unzipSync } from "fflate";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/rate-limit.middleware";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { adminDiagnosticsRoutes } from "./admin-diagnostics.routes";

const CONTENT_DISPOSITION = /^attachment; filename="reelvault-diagnostics-/;

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminDiagnosticsRoutes);
const stubs: MethodStub[] = [];

beforeEach(() => clearRateLimitBuckets());

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

async function signInAs(role: "admin" | "user"): Promise<void> {
	const id = role === "admin" ? "diagnostics-admin" : "diagnostics-user";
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
}

test("the diagnostics download refuses an anonymous caller", async () => {
	const response = await app.handle(new Request("http://localhost/admin/diagnostics"));

	expect(response.status).toBe(401);
});

test("the diagnostics download refuses a signed-in non-admin", async () => {
	await signInAs("user");

	const response = await app.handle(
		new Request("http://localhost/admin/diagnostics", { headers: { authorization: "Bearer diagnostics-user" } }),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.admin_required" });
});

test("the diagnostics download serves a bounded zip with count headers to an admin", async () => {
	await signInAs("admin");

	const response = await app.handle(
		new Request("http://localhost/admin/diagnostics", { headers: { authorization: "Bearer diagnostics-admin" } }),
	);

	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("application/zip");
	expect(response.headers.get("Content-Disposition")).toMatch(CONTENT_DISPOSITION);
	expect(response.headers.get("X-Diagnostics-Version")).toBe("1");
	expect(response.headers.get("X-Diagnostics-Entries")).toBe("7");

	const bytes = new Uint8Array(await response.arrayBuffer());
	expect(bytes[0]).toBe(0x50);
	expect(bytes[1]).toBe(0x4b);
	expect(bytes.byteLength).toBeLessThan(1024 * 1024);
	expect(Object.keys(unzipSync(bytes)).toSorted()).toContain("manifest.json");
});
