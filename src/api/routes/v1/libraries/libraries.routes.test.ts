import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Elysia } from "elysia";

import { createHttpApp } from "@/api/http-app.factory";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { imageUploadService } from "@/modules/images/image-upload.service";
import { imageRepository } from "@/repositories/images/images.repository";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { libraryWatcherService } from "@/services/libraries/watching/library-watcher.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { getStorageHealthPort, registerStorageHealthPort } from "@/utils/storage/storage-health.ports";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { PNG_ICON, SCRIPT_SVG_ICON } from "../../../../../tests/helpers/library-icon.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import {
	insertLibraries,
	insertLibraryPaths,
	insertMediaFiles,
	insertMetadata,
	insertMovies,
	insertWorkerOperations,
} from "../../../../../tests/helpers/rows.fixture";
import { countStatements } from "../../../../../tests/helpers/statement-count.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { librariesRoutes } from "./libraries.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(librariesRoutes);
const db = useTestDatabase();

const UPLOAD_ICON_PATTERN = /^upload:/;
const stubs: MethodStub[] = [];
const tempDirs: string[] = [];

beforeEach(() => {
	clearRateLimitBuckets();
	stubs.push(stubMethod(libraryWatcherService, "syncWatchers", () => Promise.resolve()));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	restoreModuleMocks();
	for (const dir of tempDirs.splice(0)) removeTreeSync(dir);
});

test("POST /libraries accepts a local videos library and reports its type", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-local-route-"));
	tempDirs.push(root);
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await app.handle(
		new Request("http://localhost/libraries", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ name: "Home videos", type: "local_videos", paths: [{ path: root }] }),
		}),
	);

	expect(response.status).toBe(201);
	const body = (await response.json()) as { type: string; name: string };
	expect(body).toMatchObject({ name: "Home videos", type: "local_videos" });
});

function postLibrary(path: string, body: object): Promise<Response> {
	return app.handle(
		new Request("http://localhost/libraries", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ name: "Movies", type: "movies", paths: [{ path }], ...body }),
		}),
	);
}

test("POST /libraries stores a scan timeout and returns it", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-timeout-route-"));
	tempDirs.push(root);
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const created = await postLibrary(root, { name: "Timed movies", scanTimeoutMinutes: 30 });
	expect(created.status).toBe(201);
	expect(((await created.json()) as { scanTimeoutMinutes: number | null }).scanTimeoutMinutes).toBe(30);
});

test("a library created without a scan timeout reads back as null and PATCH accepts zero", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-timeout-default-"));
	tempDirs.push(root);
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const created = await postLibrary(root, { name: "Default movies" });
	expect(created.status).toBe(201);
	const { id, scanTimeoutMinutes: initial } = (await created.json()) as { id: string; scanTimeoutMinutes: number | null };
	expect(initial).toBeNull();

	const patched = await app.handle(
		new Request(`http://localhost/libraries/${id}`, {
			method: "PATCH",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ scanTimeoutMinutes: 0 }),
		}),
	);
	expect(patched.status).toBe(200);
	expect(((await patched.json()) as { scanTimeoutMinutes: number | null }).scanTimeoutMinutes).toBe(0);
});

test("POST /libraries refuses scan timeouts outside zero to 1440 minutes", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-timeout-bounds-"));
	tempDirs.push(root);
	stubs.push(stubSignedInSession("admin-1", "admin"));

	expect((await postLibrary(root, { name: "Too long", scanTimeoutMinutes: 1441 })).status).toBe(400);
	expect((await postLibrary(root, { name: "Negative", scanTimeoutMinutes: -1 })).status).toBe(400);
});

test("PUT /libraries/:id/image returns the stored image id and DELETE removes it", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-library-image-"));
	tempDirs.push(root);
	stubs.push(
		stubSignedInSession("admin-1", "admin"),
		stubMethod(imageUploadService, "upload", () =>
			Promise.resolve({
				localPath: "/tmp/library-upload.png",
				contentType: "image/webp",
				width: 1,
				height: 1,
				fileSize: 68,
				sourceHash: "upload-hash",
			}),
		),
		stubMethod(imageProcessingService, "replaceLibraryImageWithUpload", () => Promise.resolve({ imageId: "image-1" })),
		stubMethod(imageRepository, "clearLibraryImage", () => Promise.resolve("image-1")),
	);

	const created = await postLibrary(root, { name: "With image" });
	const { id } = (await created.json()) as { id: string };

	const form = new FormData();
	const onePixelPng = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
		"base64",
	);
	form.set("file", new File([onePixelPng], "library.png", { type: "image/png" }));
	const uploaded = await app.handle(
		new Request(`http://localhost/libraries/${id}/image`, {
			method: "PUT",
			headers: { authorization: "Bearer test" },
			body: form,
		}),
	);

	expect(uploaded.status).toBe(200);
	expect(await uploaded.json()).toEqual({ imageId: "image-1" });

	const removed = await app.handle(
		new Request(`http://localhost/libraries/${id}/image`, {
			method: "DELETE",
			headers: { authorization: "Bearer test" },
		}),
	);

	expect(removed.status).toBe(204);
});

async function libraryIconRequest(
	libraryId: string,
	method: "GET" | "PUT" | "DELETE",
	body?: FormData,
	headers: Record<string, string> = {},
): Promise<Response> {
	const requestHeaders: Record<string, string> = { authorization: "Bearer test", ...headers };
	let payload: ArrayBuffer | undefined;
	if (body !== undefined) {
		const encoded = new Response(body);
		payload = await encoded.arrayBuffer();
		const contentType = encoded.headers.get("content-type");
		if (contentType) requestHeaders["content-type"] = contentType;
		requestHeaders["content-length"] = String(payload.byteLength);
	}

	return createHttpApp().handle(
		new Request(`http://localhost:3030/v1/libraries/${libraryId}/icon`, {
			method,
			headers: requestHeaders,
			...(payload === undefined ? {} : { body: payload }),
		}),
	);
}

function iconForm(bytes: Buffer<ArrayBuffer>, type: string): FormData {
	const form = new FormData();
	form.set("file", new File([bytes], "icon.upload", { type }));

	return form;
}

test("PUT /libraries/:id/icon stores a PNG, and GET serves its bytes to a signed-in user with the icon's safety headers", async () => {
	const [library] = await insertLibraries(db.client(), { name: "Icons", type: "movies" });
	if (!library) throw new Error("Expected the library insert to return a row");
	const admin = stubSignedInSession("admin-1", "admin");

	const uploaded = await libraryIconRequest(library.id, "PUT", iconForm(PNG_ICON, "image/png"));
	admin.restore();
	stubs.push(stubSignedInSession("viewer-1", "user"));
	const served = await libraryIconRequest(library.id, "GET");

	expect(uploaded.status).toBe(200);
	expect(await uploaded.json()).toMatchObject({ icon: expect.stringMatching(UPLOAD_ICON_PATTERN) });
	expect(served.status).toBe(200);
	expect(served.headers.get("content-type")).toBe("image/png");
	expect(served.headers.get("x-content-type-options")).toBe("nosniff");
	expect(served.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
	expect(served.headers.get("cache-control")).toBe("private, no-cache");
	expect(Buffer.from(await served.arrayBuffer())).toEqual(PNG_ICON);
});

test("PUT /libraries/:id/icon refuses an SVG with a script, and the library keeps no icon", async () => {
	const [library] = await insertLibraries(db.client(), { name: "Unsafe icon", type: "movies" });
	if (!library) throw new Error("Expected the library insert to return a row");
	const admin = stubSignedInSession("admin-1", "admin");

	const response = await libraryIconRequest(library.id, "PUT", iconForm(SCRIPT_SVG_ICON, "image/svg+xml"));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "library.icon_svg_unsafe" });
	admin.restore();
	stubs.push(stubSignedInSession("viewer-1", "user"));
	expect((await libraryIconRequest(library.id, "GET")).status).toBe(404);
});

test("DELETE /libraries/:id/icon clears the uploaded icon, and a later GET answers 404", async () => {
	const [library] = await insertLibraries(db.client(), { name: "Removable icon", type: "movies" });
	if (!library) throw new Error("Expected the library insert to return a row");
	stubs.push(stubSignedInSession("admin-1", "admin"));
	await libraryIconRequest(library.id, "PUT", iconForm(PNG_ICON, "image/png"));

	const removed = await libraryIconRequest(library.id, "DELETE");
	const afterRemoval = await libraryIconRequest(library.id, "GET");

	expect(removed.status).toBe(204);
	expect(afterRemoval.status).toBe(404);
	expect(await afterRemoval.json()).toMatchObject({ code: "library.icon_not_found" });
});

test("answers 304 when a client revalidates a library icon with its etag", async () => {
	const [library] = await insertLibraries(db.client(), { name: "Revalidated icon", type: "movies" });
	if (!library) throw new Error("Expected the library insert to return a row");
	const admin = stubSignedInSession("admin-1", "admin");

	await libraryIconRequest(library.id, "PUT", iconForm(PNG_ICON, "image/png"));
	admin.restore();
	stubs.push(stubSignedInSession("viewer-1", "user"));
	const first = await libraryIconRequest(library.id, "GET");
	const etag = first.headers.get("etag") ?? "";
	expect(first.status).toBe(200);
	expect(Buffer.from(await first.arrayBuffer())).toEqual(PNG_ICON);

	const revalidated = await libraryIconRequest(library.id, "GET", undefined, { "if-none-match": etag });

	expect(revalidated.status).toBe(304);
	expect(revalidated.headers.get("etag")).toBe(etag);
	expect(revalidated.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
	expect(await revalidated.text()).toBe("");
});

test("answers 304 when a client revalidates a library icon by its last-modified time alone", async () => {
	const [library] = await insertLibraries(db.client(), { name: "Dated icon", type: "movies" });
	if (!library) throw new Error("Expected the library insert to return a row");
	const admin = stubSignedInSession("admin-1", "admin");

	await libraryIconRequest(library.id, "PUT", iconForm(PNG_ICON, "image/png"));
	admin.restore();
	stubs.push(stubSignedInSession("viewer-1", "user"));
	const first = await libraryIconRequest(library.id, "GET");
	const lastModified = first.headers.get("last-modified") ?? "";
	const etag = first.headers.get("etag") ?? "";
	expect(first.status).toBe(200);
	expect(Buffer.from(await first.arrayBuffer())).toEqual(PNG_ICON);

	const revalidated = await libraryIconRequest(library.id, "GET", undefined, { "if-modified-since": lastModified });

	expect(revalidated.status).toBe(304);
	expect(revalidated.headers.get("etag")).toBe(etag);
	expect(await revalidated.text()).toBe("");
});

interface LibraryBody {
	id: string;
	name: string;
	type: string;
	totalMediaFiles?: number;
	mediaFileCount?: number;
	actions?: { manage?: { allowed: boolean; reason?: string } };
	paths?: Array<{ id: string; path: string }>;
	scan?: {
		libraryId: string;
		status: string;
		progressPercent: number | null;
		phase: string;
		totalFiles: number;
		analyzedFiles: number;
		changedFiles: number;
		skippedFiles: number;
		failedFiles: number;
	} | null;
	health?: {
		libraryId: string;
		lastScanAt: string | null;
		paths: Array<{ pathId: string; path: string; exists: boolean; isDirectory: boolean; watchStatus: string }>;
	};
	siblings?: Array<{ id: string; paths?: Array<{ path: string }> }>;
}

async function insertLibraryWithPath(name: string): Promise<{ libraryId: string; root: string }> {
	const root = mkdtempSync(join(tmpdir(), "rv-include-route-"));
	tempDirs.push(root);
	const [library] = await insertLibraries(db.client(), { name, type: "movies" });
	if (!library) throw new Error("Expected the library insert to return a row");
	await insertLibraryPaths(db.client(), {
		id: `path-${library.id}`,
		libraryId: library.id,
		stableKey: `${library.id}:root`,
		path: root,
	});

	return { libraryId: library.id, root };
}

function libraryRequest(libraryId: string, query = ""): Request {
	return new Request(`http://localhost/libraries/${libraryId}${query}`, { headers: { authorization: "Bearer test" } });
}

function librariesListRequest(query = ""): Request {
	return new Request(`http://localhost/libraries${query}`, { headers: { authorization: "Bearer test" } });
}

async function listedLibrary(libraryId: string, query = ""): Promise<LibraryBody> {
	const response = await app.handle(librariesListRequest(query));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: LibraryBody[] };
	const row = body.data.find((library) => library.id === libraryId);

	if (!row) throw new Error("Expected the library to be listed");

	return row;
}

test("a library answers exactly its core row without actions, scan, health or paths", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("Core movies");

	const response = await app.handle(libraryRequest(libraryId));
	const body = (await response.json()) as LibraryBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe("createdAt,icon,id,imageId,name,type,updatedAt");
	expect(body.id).toBe(libraryId);
	expect(body.name).toBe("Core movies");
	expect(body.type).toBe("movies");
});

test("include=paths adds only the library's configured paths", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId, root } = await insertLibraryWithPath("Paths movies");

	const response = await app.handle(libraryRequest(libraryId, "?include=paths"));
	const body = (await response.json()) as LibraryBody;

	expect(response.status).toBe(200);
	expect(body.paths?.map((path) => path.path)).toEqual([root]);
	expect(body).not.toHaveProperty("actions");
	expect(body).not.toHaveProperty("scan");
	expect(body).not.toHaveProperty("health");
});

test("a non-administrator include=paths answer omits the library's filesystem paths", async () => {
	stubs.push(stubSignedInSession("viewer-1", "user"));
	const { libraryId, root } = await insertLibraryWithPath("Private paths movies");

	const response = await app.handle(libraryRequest(libraryId, "?include=paths"));
	const body = (await response.json()) as LibraryBody;

	expect(response.status).toBe(200);
	expect(body).not.toHaveProperty("paths");
	expect(JSON.stringify(body)).not.toContain(root);
});

test("include=actions adds the manage decision for an administrator", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("Actions movies");

	const response = await app.handle(libraryRequest(libraryId, "?include=actions"));
	const body = (await response.json()) as LibraryBody;

	expect(response.status).toBe(200);
	expect(body.actions).toEqual({ manage: { allowed: true } });
	expect(body).not.toHaveProperty("paths");
	expect(body).not.toHaveProperty("scan");
	expect(body).not.toHaveProperty("health");
});

test("include=health adds the library's path health", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId, root } = await insertLibraryWithPath("Healthy movies");

	const response = await app.handle(libraryRequest(libraryId, "?include=health"));
	const body = (await response.json()) as LibraryBody;

	expect(response.status).toBe(200);
	expect(body.health).toEqual({
		libraryId,
		lastScanAt: null,
		paths: [{ pathId: `path-${libraryId}`, path: root, exists: true, isDirectory: true, watchStatus: "watching" }],
	});
	expect(body).not.toHaveProperty("actions");
	expect(body).not.toHaveProperty("paths");
	expect(body).not.toHaveProperty("scan");
});

test("a non-administrator include=health answer omits the library's path health", async () => {
	stubs.push(stubSignedInSession("viewer-1", "user"));
	const { libraryId, root } = await insertLibraryWithPath("Private health movies");

	const response = await app.handle(libraryRequest(libraryId, "?include=health"));
	const body = (await response.json()) as LibraryBody;

	expect(response.status).toBe(200);
	expect(body).not.toHaveProperty("health");
	expect(JSON.stringify(body)).not.toContain(root);
});

test("a missing library answers 404 with include=health even when the health read fails", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("Precedence movies");
	stubs.push(stubMethod(librariesRepository, "findHealthPaths", () => Promise.reject(new Error("database is locked"))));

	const missing = await app.handle(libraryRequest("lib-absent", "?include=health"));
	const present = await app.handle(libraryRequest(libraryId, "?include=health"));

	expect(missing.status).toBe(404);
	expect(((await missing.json()) as { code: string }).code).toBe("entity.not_found");
	expect(present.status).toBe(500);
	expect(((await present.json()) as { code: string }).code).toBe("internal");
});

test("include=paths,health reads the path rows once and stats each path once", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const root = mkdtempSync(join(tmpdir(), "rv-include-shared-"));
	tempDirs.push(root);
	const first = join(root, "movies");
	const second = join(root, "shows");
	mkdirSync(first);
	mkdirSync(second);
	await insertLibraries(db.client(), { id: "lib-shared", name: "Shared movies", type: "movies" });
	await insertLibraryPaths(db.client(), [
		{ id: "p-shared-1", libraryId: "lib-shared", stableKey: "lib-shared:1", path: first },
		{ id: "p-shared-2", libraryId: "lib-shared", stableKey: "lib-shared:2", path: second },
	]);
	const described: string[] = [];
	mockModuleWithRealExports("@/services/libraries/libraries.utils", {
		describePath: (path: string) => {
			described.push(path);

			return Promise.resolve({ exists: true, isDirectory: true });
		},
	});
	// Restoring the health read makes the request select the paths a second time (and the counter below catch it).
	stubs.push(stubMethod(librariesRepository, "findHealthPaths", () => Promise.reject(new Error("health must reuse the shared path read"))));

	const { result, statements } = await countStatements(db.sqlite(), () =>
		app.handle(libraryRequest("lib-shared", "?include=paths,health")),
	);
	const body = (await result.json()) as LibraryBody;

	expect(result.status).toBe(200);
	expect(body.paths?.map((path) => path.path).toSorted()).toEqual([first, second].toSorted());
	expect(body.health?.paths.map((path) => path.path).toSorted()).toEqual([first, second].toSorted());
	expect(described.toSorted()).toEqual([first, second].toSorted());
	expect(statements.filter((sql) => sql.includes('"library_paths"'))).toHaveLength(1);
});

test("a degraded path root still reports unhealthy when the path rows are shared", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const root = mkdtempSync(join(tmpdir(), "rv-include-degraded-"));
	tempDirs.push(root);
	await insertLibraries(db.client(), { id: "lib-degraded", name: "Degraded movies", type: "movies" });
	await insertLibraryPaths(db.client(), [{ id: "p-degraded", libraryId: "lib-degraded", stableKey: "lib-degraded:root", path: root }]);

	const healthy = (await (await app.handle(libraryRequest("lib-degraded", "?include=paths,health"))).json()) as LibraryBody;
	const previousPort = getStorageHealthPort();
	// A dead mount: the recovery probe on the root fails, so every bounded stat is refused.
	registerStorageHealthPort({
		getRootForPath: () => "/nonexistent-rv-b2-dead-mount",
		isRootDegraded: () => true,
		recordFailure: () => undefined,
		recordSuccess: () => undefined,
	});
	try {
		const degraded = (await (await app.handle(libraryRequest("lib-degraded", "?include=paths,health"))).json()) as LibraryBody;

		expect(healthy.health?.paths).toEqual([{ pathId: "p-degraded", path: root, exists: true, isDirectory: true, watchStatus: "watching" }]);
		expect(degraded.paths?.map((path) => path.path)).toEqual([root]);
		expect(degraded.health?.paths).toEqual([
			{ pathId: "p-degraded", path: root, exists: false, isDirectory: false, watchStatus: "watching" },
		]);
	} finally {
		registerStorageHealthPort(previousPort);
	}
});

test("include=scan answers null when no scan is queued or running for the library", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("Idle movies");

	const response = await app.handle(libraryRequest(libraryId, "?include=scan"));
	const body = (await response.json()) as LibraryBody;

	expect(response.status).toBe(200);
	expect(body.scan).toBeNull();
	expect(body).not.toHaveProperty("actions");
	expect(body).not.toHaveProperty("paths");
	expect(body).not.toHaveProperty("health");
});

test("include=scan adds the running scan's progress and counters", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("Scanning movies");
	await insertWorkerOperations(db.client(), {
		id: "scan-include-running",
		type: "library-scanning",
		referenceType: "library",
		referenceId: libraryId,
		status: "running",
		progressPercent: 40,
		scanPhase: "enqueueing",
		totalFiles: 10,
		analyzedFiles: 10,
		changedFiles: 4,
		skippedFiles: 6,
		failedFiles: 0,
		createdAt: new Date(1_000_000),
	});

	const response = await app.handle(libraryRequest(libraryId, "?include=scan"));
	const body = (await response.json()) as LibraryBody;

	expect(response.status).toBe(200);
	expect(body.scan).toEqual({
		libraryId,
		status: "running",
		progressPercent: 40,
		phase: "enqueueing",
		totalFiles: 10,
		analyzedFiles: 10,
		changedFiles: 4,
		skippedFiles: 6,
		failedFiles: 0,
	});
	expect(body).not.toHaveProperty("actions");
	expect(body).not.toHaveProperty("paths");
	expect(body).not.toHaveProperty("health");
});

test("an explicit siblings=true keeps the full detail with every other library", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId, root } = await insertLibraryWithPath("Sibling movies");
	const otherRoot = mkdtempSync(join(tmpdir(), "rv-sibling-route-"));
	tempDirs.push(otherRoot);
	const [other] = await insertLibraries(db.client(), { name: "Sibling shows", type: "tv_shows" });
	if (!other) throw new Error("Expected the library insert to return a row");
	await insertLibraryPaths(db.client(), {
		id: `path-${other.id}`,
		libraryId: other.id,
		stableKey: `${other.id}:root`,
		path: otherRoot,
	});

	const response = await app.handle(libraryRequest(libraryId, "?siblings=true"));
	const body = (await response.json()) as LibraryBody;

	expect(response.status).toBe(200);
	expect(body.paths?.map((path) => path.path)).toEqual([root]);
	expect(body.siblings?.map((sibling) => sibling.id)).toContain(other.id);
	expect(body.siblings?.map((sibling) => sibling.id)).not.toContain(libraryId);
	const sibling = body.siblings?.find((item) => item.id === other.id);
	expect(sibling?.paths?.map((path) => path.path)).toEqual([otherRoot]);
});

test("a non-administrator siblings=true answer omits paths from the library and every sibling", async () => {
	stubs.push(stubSignedInSession("viewer-1", "user"));
	const { libraryId, root } = await insertLibraryWithPath("Private sibling movies");
	const otherRoot = mkdtempSync(join(tmpdir(), "rv-private-sibling-route-"));
	tempDirs.push(otherRoot);
	const [other] = await insertLibraries(db.client(), { name: "Private sibling shows", type: "tv_shows" });
	if (!other) throw new Error("Expected the library insert to return a row");
	await insertLibraryPaths(db.client(), {
		id: `path-${other.id}`,
		libraryId: other.id,
		stableKey: `${other.id}:root`,
		path: otherRoot,
	});

	const response = await app.handle(libraryRequest(libraryId, "?siblings=true"));
	const body = (await response.json()) as LibraryBody;

	expect(response.status).toBe(200);
	expect(body).not.toHaveProperty("paths");
	expect(body.siblings?.map((sibling) => sibling.id)).toContain(other.id);
	for (const sibling of body.siblings ?? []) expect(sibling).not.toHaveProperty("paths");
	expect(JSON.stringify(body)).not.toContain(root);
	expect(JSON.stringify(body)).not.toContain(otherRoot);
});

test("an unknown include name is refused with validation.invalid_include", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("Strict movies");

	const response = await app.handle(libraryRequest(libraryId, "?include=secrets"));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});

test("the library list answers exactly each library's core row without actions, scan, health or paths", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("List core movies");

	const row = await listedLibrary(libraryId);

	expect(Object.keys(row).toSorted().join(",")).toBe("createdAt,icon,id,imageId,name,type,updatedAt");
	expect(row.id).toBe(libraryId);
	expect(row.name).toBe("List core movies");
	expect(row.type).toBe("movies");
});

test("the library list adds only the configured paths when include=paths asks for them", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId, root } = await insertLibraryWithPath("List paths movies");

	const row = await listedLibrary(libraryId, "?include=paths");

	expect(row.paths?.map((path) => path.path)).toEqual([root]);
	expect(row).not.toHaveProperty("actions");
	expect(row).not.toHaveProperty("scan");
	expect(row).not.toHaveProperty("health");
});

test("the library list omits paths and path health for a non-administrator even when included", async () => {
	stubs.push(stubSignedInSession("viewer-1", "user"));
	const { libraryId, root } = await insertLibraryWithPath("List private movies");

	const row = await listedLibrary(libraryId, "?include=paths,health");

	expect(row).not.toHaveProperty("paths");
	expect(row).not.toHaveProperty("health");
	expect(JSON.stringify(row)).not.toContain(root);
});

test("the library list adds the manage decision for an administrator when include=actions asks for it", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("List actions movies");

	const row = await listedLibrary(libraryId, "?include=actions");

	expect(row.actions).toEqual({ manage: { allowed: true } });
	expect(row).not.toHaveProperty("paths");
	expect(row).not.toHaveProperty("scan");
	expect(row).not.toHaveProperty("health");
});

test("the library list adds each library's path health when include=health asks for it", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId, root } = await insertLibraryWithPath("List healthy movies");

	const row = await listedLibrary(libraryId, "?include=health");

	expect(row.health).toEqual({
		libraryId,
		lastScanAt: null,
		paths: [{ pathId: `path-${libraryId}`, path: root, exists: true, isDirectory: true, watchStatus: "watching" }],
	});
	expect(row).not.toHaveProperty("actions");
	expect(row).not.toHaveProperty("paths");
	expect(row).not.toHaveProperty("scan");
});

test("the library list answers scan null when include=scan asks and no scan is queued or running for the library", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("List idle movies");

	const row = await listedLibrary(libraryId, "?include=scan");

	expect(row.scan).toBeNull();
	expect(row).not.toHaveProperty("actions");
	expect(row).not.toHaveProperty("paths");
	expect(row).not.toHaveProperty("health");
});

test("the library list adds the running scan when include=scan asks for it", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("List scanning movies");
	await insertWorkerOperations(db.client(), {
		id: "scan-list-running",
		type: "library-scanning",
		referenceType: "library",
		referenceId: libraryId,
		status: "running",
		progressPercent: 40,
		scanPhase: "enqueueing",
		totalFiles: 10,
		analyzedFiles: 10,
		changedFiles: 4,
		skippedFiles: 6,
		failedFiles: 0,
		createdAt: new Date(1_000_000),
	});

	const row = await listedLibrary(libraryId, "?include=scan");

	expect(row.scan).toEqual({
		libraryId,
		status: "running",
		progressPercent: 40,
		phase: "enqueueing",
		totalFiles: 10,
		analyzedFiles: 10,
		changedFiles: 4,
		skippedFiles: 6,
		failedFiles: 0,
	});
	expect(row).not.toHaveProperty("actions");
	expect(row).not.toHaveProperty("paths");
	expect(row).not.toHaveProperty("health");
});

test("the v1 library routes no longer answer the old global scan-progress and health paths", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const scanProgress = await app.handle(librariesListRequest("/scan-progress"));
	const health = await app.handle(librariesListRequest("/health"));

	expect([scanProgress.status, health.status]).toEqual([404, 404]);
});

test("the library list projects each row to the requested fields", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("List fields movies");

	const row = await listedLibrary(libraryId, "?fields=id,name");

	expect(Object.keys(row).toSorted().join(",")).toBe("id,name");
	expect(row.name).toBe("List fields movies");
});

test("an unknown include name on the library list is refused with validation.invalid_include", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await app.handle(librariesListRequest("?include=secrets"));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});

test("a projected non-core field rides the library detail", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("Projected fields");

	const response = await app.handle(libraryRequest(libraryId, "?fields=id,name,providerPriorities,scanTimeoutMinutes"));
	const body = (await response.json()) as { id: string; providerPriorities?: unknown[]; scanTimeoutMinutes?: number };

	expect(response.status).toBe(200);
	expect(body.id).toBe(libraryId);
	expect(Array.isArray(body.providerPriorities)).toBe(true);
	expect(body.scanTimeoutMinutes === null || typeof body.scanTimeoutMinutes === "number").toBe(true);
});

test("a projected counter rides the library list row", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("List counters");

	const row = await listedLibrary(libraryId, "?fields=id,name,totalMediaFiles");

	expect(row.totalMediaFiles).toBe(0);
});

test("a projected media file count loads the stats instead of answering zero", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { libraryId } = await insertLibraryWithPath("Counted files");
	await insertMetadata(db.client(), { id: "meta-count", stableKey: "meta-count", title: "Film", type: "movie", releaseDate: "2020-01-01" });
	await insertMovies(db.client(), { id: "movie-count", stableKey: "meta-count", metadataId: "meta-count" });
	await insertMediaFiles(db.client(), {
		libraryId,
		metadataId: "meta-count",
		movieId: "movie-count",
		filePath: "/counted/file.mkv",
		fileName: "file.mkv",
	});

	const row = await listedLibrary(libraryId, "?fields=id,name,mediaFileCount");

	expect(row.mediaFileCount).toBe(1);
});
