import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { invalidateOrphanSidecarReport } from "@/services/admin/sidecars/orphan-sidecars/orphan-sidecars.detector";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { fileExists } from "@/utils/filesystem/file.utils";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminSidecarsRoutes } from "./admin-sidecars.routes";

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminSidecarsRoutes);
const headers = { authorization: "Bearer sidecars-admin" };
const stubs: MethodStub[] = [];
const EXPORT_FILENAME_REGEX = /^attachment; filename="orphan-sidecars-\d{4}-\d{2}-\d{2}\.json"$/;

let root: string;
let secondRoot: string;
let outsideRoot: string | undefined;

beforeEach(async () => {
	clearRateLimitBuckets();
	invalidateOrphanSidecarReport();
	root = await mkdtemp(join(tmpdir(), "rv-sidecars-route-"));
	secondRoot = await mkdtemp(join(tmpdir(), "rv-sidecars-second-"));
	outsideRoot = undefined;
	const client = db.client();
	await client.insert(schema.users).values({
		id: "sidecars-admin",
		name: "sidecars-admin",
		email: "sidecars-admin@example.com",
		emailVerified: true,
		role: "admin",
	});
	await client.insert(schema.libraries).values([
		{ id: "lib-1", name: "Movies", type: "movies" },
		{ id: "lib-2", name: "Shows", type: "tv_shows" },
	]);
	await client.insert(schema.libraryPaths).values([
		{ id: "path-1", libraryId: "lib-1", stableKey: "path-1", path: root },
		{ id: "path-2", libraryId: "lib-2", stableKey: "path-2", path: secondRoot },
	]);
	stubs.push(
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "sidecars-admin",
				name: "sidecars-admin",
				email: "sidecars-admin@example.com",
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
	invalidateOrphanSidecarReport();
	await removeTree(root);
	await removeTree(secondRoot);
	if (outsideRoot) await removeTree(outsideRoot);
});

async function place(filePath: string, size = 3): Promise<void> {
	await mkdir(dirname(join(root, filePath)), { recursive: true });
	await writeFile(join(root, filePath), "x".repeat(size));
}

async function seedMediaFile(relativePath: string): Promise<void> {
	const client = db.client();
	await client.insert(schema.metadata).values({
		id: "meta-1",
		stableKey: "meta-1",
		title: "Movie",
		type: "movie",
		releaseDate: "2020-01-01",
	});
	await client.insert(schema.movies).values({ id: "movie-1", stableKey: "movie-1", metadataId: "meta-1" });
	await client.insert(schema.mediaFiles).values({
		id: "mf-1",
		libraryId: "lib-1",
		metadataId: "meta-1",
		movieId: "movie-1",
		filePath: join(root, relativePath),
		fileName: basename(relativePath),
	});
}

interface ListBody {
	data: Array<Record<string, unknown>>;
	total: number;
	totalPages: number;
	hasMore: boolean;
}

async function actionRequest(method: "DELETE" | "POST", path: string, body: object): Promise<Response> {
	return await app.handle(
		new Request(`http://localhost/admin${path}`, {
			method,
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	);
}

async function list(query: string): Promise<ListBody> {
	const response = await app.handle(new Request(`http://localhost/admin/sidecars/orphans?${query}`, { headers }));
	expect(response.status).toBe(200);

	return (await response.json()) as ListBody;
}

describe("orphan sidecar detection", () => {
	test("reports only managed sidecars without an owning media file", async () => {
		await seedMediaFile("Movie (2020).mkv");
		for (const owned of ["Movie (2020).nfo", "Movie (2020).pl.srt", "movie.reelvault.nfo", "poster.jpg"]) {
			await place(owned);
		}
		await place("extras/old.en.srt");
		await place("extras/poster.jpg");
		await place("extras/stray.nfo", 5);
		await place("extras/family.jpg");
		await place("extras/notes.txt");
		const stamped = join(root, "extras/stray.nfo");
		await utimes(stamped, new Date("2026-01-02T03:04:05Z"), new Date("2026-01-02T03:04:05Z"));

		const body = await list("sortBy=path&sortOrder=asc");

		expect(body.data.map((row) => row.path)).toEqual(["extras/old.en.srt", "extras/poster.jpg", "extras/stray.nfo"]);
		expect(body.data.map((row) => row.type)).toEqual(["subtitle", "artwork", "nfo"]);
		expect(body.data[2]).toMatchObject({
			size: 5,
			modifiedAt: "2026-01-02T03:04:05.000Z",
			library: { id: "lib-1", name: "Movies" },
			actions: ["delete", "move", "export"],
		});
		expect(body.total).toBe(3);
	});

	test("the report is cached until a mutation invalidates it", async () => {
		await place("first.nfo");
		expect((await list("")).total).toBe(1);

		await place("second.nfo");
		expect((await list("")).total).toBe(1);

		invalidateOrphanSidecarReport();
		expect((await list("")).total).toBe(2);
	});

	test("refuses anonymous callers", async () => {
		const response = await app.handle(new Request("http://localhost/admin/sidecars/orphans"));

		expect(response.status).toBe(401);
	});
});

describe("orphan sidecar list query contract", () => {
	async function seedOrphans(): Promise<void> {
		await place("alpha.nfo");
		await place("beta.nfo", 12);
		await place("gamma.en.srt", 24);
		await writeFile(join(secondRoot, "other.nfo"), "x");
	}

	test("type, text and library filters narrow the report", async () => {
		await seedOrphans();

		expect((await list("type=nfo&sortBy=path&sortOrder=asc")).data.map((row) => row.path)).toEqual(["alpha.nfo", "beta.nfo", "other.nfo"]);
		expect((await list("q=beta")).data.map((row) => row.path)).toEqual(["beta.nfo"]);
		expect((await list("libraryId=lib-2")).data.map((row) => row.path)).toEqual(["other.nfo"]);
		expect((await list("type=subtitle&libraryId=lib-2")).total).toBe(0);
	});

	test("pagination, sorting and projection use the shared list envelope", async () => {
		await seedOrphans();

		const first = await list("type=nfo&sortBy=path&sortOrder=asc&page=1&limit=1");
		expect(first.data.map((row) => row.path)).toEqual(["alpha.nfo"]);
		expect(first).toMatchObject({ total: 3, totalPages: 3, hasMore: true });

		const second = await list("type=nfo&sortBy=path&sortOrder=asc&page=2&limit=1");
		expect(second.data.map((row) => row.path)).toEqual(["beta.nfo"]);
		expect(second).toMatchObject({ total: 3, totalPages: 3, hasMore: true });

		const third = await list("type=nfo&sortBy=path&sortOrder=asc&page=3&limit=1");
		expect(third.data.map((row) => row.path)).toEqual(["other.nfo"]);
		expect(third.hasMore).toBe(false);

		const bySize = await list("sortBy=size&sortOrder=desc");
		expect(bySize.data.map((row) => row.path)).toEqual(["gamma.en.srt", "beta.nfo", "alpha.nfo", "other.nfo"]);

		const projected = await list("fields=path,type&sortBy=path&sortOrder=asc");
		expect(projected.data).toEqual([
			{ path: "alpha.nfo", type: "nfo" },
			{ path: "beta.nfo", type: "nfo" },
			{ path: "gamma.en.srt", type: "subtitle" },
			{ path: "other.nfo", type: "nfo" },
		]);
		const full = await list("sortBy=path&sortOrder=asc");
		expect(full.data[0]).toMatchObject({ path: "alpha.nfo", type: "nfo", size: 3, library: { id: "lib-1", name: "Movies" } });
	});
});

describe("orphan sidecar list sorting", () => {
	test("path order reverses only for a descending path sort", async () => {
		await place("a-tie.nfo", 10);
		await place("b-tie.nfo", 10);
		await writeFile(join(secondRoot, "c-tie.en.srt"), "x".repeat(10));
		await place("d-other.nfo", 5);

		expect((await list("")).data.map((row) => row.path)).toEqual(["a-tie.nfo", "b-tie.nfo", "c-tie.en.srt", "d-other.nfo"]);
		expect((await list("sortBy=path&sortOrder=asc")).data.map((row) => row.path)).toEqual([
			"a-tie.nfo",
			"b-tie.nfo",
			"c-tie.en.srt",
			"d-other.nfo",
		]);
		expect((await list("sortBy=path&sortOrder=desc")).data.map((row) => row.path)).toEqual([
			"d-other.nfo",
			"c-tie.en.srt",
			"b-tie.nfo",
			"a-tie.nfo",
		]);
	});

	test("ties on the primary field keep ascending path order in both sort directions", async () => {
		await place("a-tie.nfo", 10);
		await place("b-tie.nfo", 10);
		await writeFile(join(secondRoot, "c-tie.en.srt"), "x".repeat(10));
		await place("d-other.nfo", 5);
		const jan1 = new Date("2026-01-01T00:00:00Z");
		const jan2 = new Date("2026-01-02T00:00:00Z");
		const jan3 = new Date("2026-01-03T00:00:00Z");
		await utimes(join(root, "a-tie.nfo"), jan1, jan1);
		await utimes(join(root, "b-tie.nfo"), jan1, jan1);
		await utimes(join(secondRoot, "c-tie.en.srt"), jan3, jan3);
		await utimes(join(root, "d-other.nfo"), jan2, jan2);

		expect((await list("sortBy=size&sortOrder=asc")).data.map((row) => row.path)).toEqual([
			"d-other.nfo",
			"a-tie.nfo",
			"b-tie.nfo",
			"c-tie.en.srt",
		]);
		expect((await list("sortBy=size&sortOrder=desc")).data.map((row) => row.path)).toEqual([
			"a-tie.nfo",
			"b-tie.nfo",
			"c-tie.en.srt",
			"d-other.nfo",
		]);
		expect((await list("sortBy=type&sortOrder=asc")).data.map((row) => row.path)).toEqual([
			"a-tie.nfo",
			"b-tie.nfo",
			"d-other.nfo",
			"c-tie.en.srt",
		]);
		expect((await list("sortBy=type&sortOrder=desc")).data.map((row) => row.path)).toEqual([
			"c-tie.en.srt",
			"a-tie.nfo",
			"b-tie.nfo",
			"d-other.nfo",
		]);
		expect((await list("sortBy=library&sortOrder=asc")).data.map((row) => row.path)).toEqual([
			"a-tie.nfo",
			"b-tie.nfo",
			"d-other.nfo",
			"c-tie.en.srt",
		]);
		expect((await list("sortBy=library&sortOrder=desc")).data.map((row) => row.path)).toEqual([
			"c-tie.en.srt",
			"a-tie.nfo",
			"b-tie.nfo",
			"d-other.nfo",
		]);
		expect((await list("sortBy=modifiedAt&sortOrder=asc")).data.map((row) => row.path)).toEqual([
			"a-tie.nfo",
			"b-tie.nfo",
			"d-other.nfo",
			"c-tie.en.srt",
		]);
		expect((await list("sortBy=modifiedAt&sortOrder=desc")).data.map((row) => row.path)).toEqual([
			"c-tie.en.srt",
			"d-other.nfo",
			"a-tie.nfo",
			"b-tie.nfo",
		]);
	});
});

describe("orphan sidecar delete", () => {
	test("delete requires confirmation, removes one or many orphans and writes an audit entry", async () => {
		await place("one.nfo");
		await place("two.nfo");
		const unconfirmed = await actionRequest("POST", "/sidecars/orphans/bulk-delete", {
			libraryId: "lib-1",
			paths: ["one.nfo", "two.nfo"],
		});

		expect(unconfirmed.status).toBe(400);
		expect(await unconfirmed.json()).toMatchObject({ code: "sidecar.confirmation_required" });
		expect(await fileExists(join(root, "one.nfo"))).toBe(true);

		const deleted = await actionRequest("POST", "/sidecars/orphans/bulk-delete", {
			libraryId: "lib-1",
			paths: ["one.nfo", "two.nfo"],
			confirm: true,
		});

		expect(deleted.status).toBe(200);
		expect(await deleted.json()).toEqual({ deletedCount: 2 });
		expect(await fileExists(join(root, "one.nfo"))).toBe(false);
		expect(await fileExists(join(root, "two.nfo"))).toBe(false);
		expect((await list("")).total).toBe(0);

		const audit = await db
			.client()
			.select({
				action: schema.adminAuditLogs.action,
				resourceType: schema.adminAuditLogs.resourceType,
				resourceId: schema.adminAuditLogs.resourceId,
			})
			.from(schema.adminAuditLogs);
		expect(audit).toEqual([{ action: "delete", resourceType: "orphan_sidecar", resourceId: "lib-1" }]);
	});

	test("delete refuses traversal and paths that are not in the report", async () => {
		await seedMediaFile("Movie (2020).mkv");
		await place("Movie (2020).nfo");
		await writeFile(join(root, "secret.nfo"), "x");

		const traversal = await actionRequest("POST", "/sidecars/orphans/bulk-delete", {
			libraryId: "lib-1",
			paths: ["../secret.nfo"],
			confirm: true,
		});
		expect(traversal.status).toBe(400);
		expect(await traversal.json()).toMatchObject({ code: "sidecar.path_invalid" });
		expect(await fileExists(join(root, "secret.nfo"))).toBe(true);

		const owned = await actionRequest("POST", "/sidecars/orphans/bulk-delete", {
			libraryId: "lib-1",
			paths: ["Movie (2020).nfo"],
			confirm: true,
		});
		expect(owned.status).toBe(404);
		expect(await owned.json()).toMatchObject({ code: "sidecar.not_found" });
		expect(await fileExists(join(root, "Movie (2020).nfo"))).toBe(true);
	});
});

describe("orphan sidecar move and export", () => {
	test("move confines the target to the library and refuses traversal and collisions", async () => {
		await place("extras/stray.nfo");
		await mkdir(join(root, "archive"));

		const escaped = await actionRequest("POST", "/sidecars/orphans/bulk-move", {
			libraryId: "lib-1",
			paths: ["extras/stray.nfo"],
			targetFolder: "../outside",
		});
		expect(escaped.status).toBe(400);
		expect(await escaped.json()).toMatchObject({ code: "sidecar.target_invalid" });

		const outside = await actionRequest("POST", "/sidecars/orphans/bulk-move", {
			libraryId: "lib-1",
			paths: ["extras/stray.nfo"],
			targetFolder: join(tmpdir(), "rv-sidecars-outside"),
		});
		expect(outside.status).toBe(400);
		expect(await outside.json()).toMatchObject({ code: "sidecar.target_invalid" });

		const moved = await actionRequest("POST", "/sidecars/orphans/bulk-move", {
			libraryId: "lib-1",
			paths: ["extras/stray.nfo"],
			targetFolder: "archive",
		});
		expect(moved.status).toBe(200);
		expect(await moved.json()).toEqual({ movedCount: 1, targetFolder: join(root, "archive") });
		expect(await fileExists(join(root, "archive/stray.nfo"))).toBe(true);
		expect(await fileExists(join(root, "extras/stray.nfo"))).toBe(false);
		expect((await list("")).data.map((row) => row.path)).toEqual(["archive/stray.nfo"]);

		await place("collision.nfo");
		await writeFile(join(root, "archive/collision.nfo"), "x");
		invalidateOrphanSidecarReport();
		const conflict = await actionRequest("POST", "/sidecars/orphans/bulk-move", {
			libraryId: "lib-1",
			paths: ["collision.nfo"],
			targetFolder: "archive",
		});
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toMatchObject({ code: "sidecar.target_exists" });
	});

	test("refuses a move into a library symlink that resolves outside", async () => {
		await place("extras/linked.nfo");
		outsideRoot = await mkdtemp(join(tmpdir(), "rv-sidecars-outside-"));
		await symlink(outsideRoot, join(root, "link"), "dir");

		const response = await actionRequest("POST", "/sidecars/orphans/bulk-move", {
			libraryId: "lib-1",
			paths: ["extras/linked.nfo"],
			targetFolder: "link",
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "sidecar.target_invalid" });
		expect(await fileExists(join(outsideRoot, "linked.nfo"))).toBe(false);
		expect(await fileExists(join(root, "extras/linked.nfo"))).toBe(true);
	});

	test("export returns the filtered report as a JSON attachment and audits the export", async () => {
		await place("alpha.nfo");
		await place("beta.en.srt");
		const stamped = join(root, "alpha.nfo");
		await utimes(stamped, new Date("2026-03-04T05:06:07Z"), new Date("2026-03-04T05:06:07Z"));
		const response = await app.handle(new Request("http://localhost/admin/sidecars/orphans/export?type=nfo&sortBy=path", { headers }));

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
		expect(response.headers.get("Content-Disposition")).toMatch(EXPORT_FILENAME_REGEX);
		const body = await response.json();
		expect(body.count).toBe(1);
		expect(body.items).toEqual([
			{
				path: "alpha.nfo",
				type: "nfo",
				size: 3,
				modifiedAt: "2026-03-04T05:06:07.000Z",
				library: { id: "lib-1", name: "Movies" },
				actions: ["delete", "move", "export"],
			},
		]);

		const audit = await db
			.client()
			.select({ action: schema.adminAuditLogs.action, resourceType: schema.adminAuditLogs.resourceType })
			.from(schema.adminAuditLogs);
		expect(audit).toEqual([{ action: "create", resourceType: "orphan_sidecar_report" }]);
	});
});
