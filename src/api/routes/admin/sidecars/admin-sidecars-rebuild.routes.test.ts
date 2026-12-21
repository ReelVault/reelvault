import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { fileExists } from "@/utils/filesystem/file.utils";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminSidecarsRoutes } from "./admin-sidecars.routes";

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminSidecarsRoutes);
const headers = { authorization: "Bearer sidecars-admin", "content-type": "application/json" };
const stubs: MethodStub[] = [];
const SIDECAR = "movie.reelvault.nfo";
let root: string;

beforeEach(async () => {
	clearRateLimitBuckets();
	root = await mkdtemp(join(tmpdir(), "rv-rebuild-route-"));
	await mkdir(join(root, "Movie"));
	const client = db.client();
	await client.insert(schema.users).values({
		id: "sidecars-admin",
		name: "Admin",
		email: "admin@example.com",
		emailVerified: true,
		role: "admin",
	});
	await client.insert(schema.libraries).values({
		id: "lib-1",
		name: "Movies",
		type: "movies",
		metadataStorageMode: "database_and_sidecar",
	});
	await client.insert(schema.libraryPaths).values({ id: "path-1", libraryId: "lib-1", stableKey: "path-1", path: root });
	await client.insert(schema.metadata).values({
		id: "meta-1",
		stableKey: "meta-1",
		title: "Road Movie",
		type: "movie",
		releaseDate: "2020-01-01",
	});
	await client.insert(schema.movies).values({ id: "movie-1", stableKey: "meta-1", metadataId: "meta-1" });
	await client.insert(schema.mediaFiles).values({
		id: "file-1",
		libraryId: "lib-1",
		metadataId: "meta-1",
		movieId: "movie-1",
		filePath: join(root, "Movie", "Movie.mkv"),
		fileName: "Movie.mkv",
	});
	stubs.push(
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "sidecars-admin",
				name: "Admin",
				email: "admin@example.com",
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
				role: "admin",
				banned: false,
			},
			session: { id: "session-1" },
		})),
	);
});

afterEach(async () => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	await removeTree(root);
});

async function post(path: string, body: object): Promise<Response> {
	return await app.handle(
		new Request(`http://localhost/admin${path}`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		}),
	);
}

describe("admin sidecar rebuild routes", () => {
	test("dry run returns a plan and creates no document", async () => {
		const response = await post("/sidecars/rebuild", { libraryId: "lib-1", dryRun: true });

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			titleCount: 1,
			sidecarCount: 1,
			existingCount: 0,
			missingMediaPathCount: 1,
			missingMediaPaths: [join(root, "Movie", "Movie.mkv")],
		});
		expect(await fileExists(join(root, "Movie", SIDECAR))).toBe(false);
	});

	test("rebuild writes the document and audits the run", async () => {
		const response = await post("/sidecars/rebuild", { libraryId: "lib-1" });

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ titles: 1, written: 1, failed: 0 });
		expect(await fileExists(join(root, "Movie", SIDECAR))).toBe(true);
		const audit = await db
			.client()
			.select({ action: schema.adminAuditLogs.action, resourceType: schema.adminAuditLogs.resourceType })
			.from(schema.adminAuditLogs);
		expect(audit).toEqual([{ action: "update", resourceType: "sidecar_rebuild" }]);
	});

	test("manual save rejects an unknown title with a stable error code", async () => {
		const response = await post("/sidecars/rebuild", { metadataIds: ["missing"] });

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({ code: "sidecar.title_not_found" });
		expect(await fileExists(join(root, "Movie", SIDECAR))).toBe(false);
	});
});
