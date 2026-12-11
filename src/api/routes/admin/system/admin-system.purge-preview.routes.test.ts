import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { getOptimizedImageCacheDir } from "@/modules/images/image-cache-key.utils";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminSystemRoutes } from "./admin-system.routes";

const ADMIN_HEADERS = { authorization: "Bearer admin", "content-type": "application/json" };
const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminSystemRoutes);
const stubs: MethodStub[] = [];
const cacheDir = getOptimizedImageCacheDir();
const cacheFile = join(cacheDir, "purge-preview-fixture.webp");

beforeEach(async () => {
	await rm(cacheDir, { recursive: true, force: true });
	await mkdir(cacheDir, { recursive: true });
	await writeFile(cacheFile, "payload");
	await db.client().insert(schema.users).values({
		id: "purge-admin",
		name: "purge-admin",
		email: "purge-admin@example.com",
		emailVerified: true,
		role: "admin",
	});
	stubs.push(
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "purge-admin",
				name: "purge-admin",
				email: "purge-admin@example.com",
				emailVerified: true,
				role: "admin" as const,
				banned: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: { id: "session-purge-admin" },
		})),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

test("an image-cache purge previews by default and leaves the cached file in place", async () => {
	const response = await app.handle(
		new Request("http://localhost/admin/image-cache/purge", { method: "POST", headers: ADMIN_HEADERS, body: "{}" }),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ dryRun: true, files: 1, bytes: 7, paths: [cacheFile] });
	expect(existsSync(cacheFile)).toBe(true);
});

test("an explicit image-cache purge deletes the same files it counted", async () => {
	const response = await app.handle(
		new Request("http://localhost/admin/image-cache/purge", {
			method: "POST",
			headers: ADMIN_HEADERS,
			body: JSON.stringify({ dryRun: false }),
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ dryRun: false, files: 1, bytes: 7 });
	expect(existsSync(cacheFile)).toBe(false);
});
