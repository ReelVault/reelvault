import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/rate-limit.middleware";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { imageUploadService } from "@/modules/images/image-upload.service";
import { imageRepository } from "@/repositories/images.repository";
import { libraryWatcherService } from "@/services/libraries/watching/library-watcher.service";
import { removeTreeSync } from "@/utils/directory.utils";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { librariesRoutes } from "./libraries.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(librariesRoutes);
useTestDatabase();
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
