import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { createHttpApp } from "@/api/http-app.factory";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { imageUploadService } from "@/modules/images/image-upload.service";
import { imageRepository } from "@/repositories/images/images.repository";
import { libraryWatcherService } from "@/services/libraries/watching/library-watcher.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { PNG_ICON, SCRIPT_SVG_ICON } from "../../../../../tests/helpers/library-icon.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertLibraries } from "../../../../../tests/helpers/rows.fixture";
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

test("POST /libraries stores a scan timeout and GET /libraries/:id returns it", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-timeout-route-"));
	tempDirs.push(root);
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const created = await postLibrary(root, { name: "Timed movies", scanTimeoutMinutes: 30 });
	expect(created.status).toBe(201);
	const { id } = (await created.json()) as { id: string };

	const detail = await app.handle(new Request(`http://localhost/libraries/${id}`, { headers: { authorization: "Bearer test" } }));
	expect(detail.status).toBe(200);
	expect(((await detail.json()) as { scanTimeoutMinutes: number | null }).scanTimeoutMinutes).toBe(30);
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

test("POST /libraries/:id/image returns the stored image id and DELETE removes it", async () => {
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
			method: "POST",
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

	expect(removed.status).toBe(200);
	expect(await removed.json()).toEqual({ success: true });
});

function libraryIconRequest(libraryId: string, method: "GET" | "PUT" | "DELETE", body?: FormData): Promise<Response> {
	return createHttpApp().handle(
		new Request(`http://localhost:3030/v1/libraries/${libraryId}/icon`, {
			method,
			headers: { authorization: "Bearer test" },
			...(body === undefined ? {} : { body }),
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
	expect(served.headers.get("cache-control")).toBe("private, max-age=0");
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

	expect(removed.status).toBe(200);
	expect(await removed.json()).toEqual({ success: true });
	expect(afterRemoval.status).toBe(404);
	expect(await afterRemoval.json()).toMatchObject({ code: "library.icon_not_found" });
});
