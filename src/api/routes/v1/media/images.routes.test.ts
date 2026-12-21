import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { compressionMiddleware } from "@/api/middleware/http/compression.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { requestDedupMiddleware } from "@/api/middleware/http/request-dedup.middleware";
import { serverConfig } from "@/config/server/server.config";
import { imagesService } from "@/modules/images/images.service";
import { createDirectory } from "@/utils/filesystem/directory.utils";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertImages } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { imagesRoutes } from "./images.routes";

// The production dedupe-before-cache order: the image route enrolls in dedupe
// only, so these rows pin its headers and coalescing without a response cache.
const app = new Elysia()
	.use(domainErrorsMiddleware)
	.use(requestDedupMiddleware)
	.use(responseCacheMiddleware)
	.use(compressionMiddleware)
	.use(cors({ origin: () => true }))
	.use(imagesRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];
const IMAGE_BODY = "fake-webp-bytes-for-the-image-route";
const IMAGE_PATH = join(serverConfig.paths.images, "route-image.webp");

beforeEach(() => {
	clearRateLimitBuckets();
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

afterAll(() => {
	clearRateLimitBuckets();
});

async function seedImage(): Promise<void> {
	await createDirectory(serverConfig.paths.images);
	await Bun.write(IMAGE_PATH, IMAGE_BODY);
	await insertImages(client(), {
		id: "route-image-1",
		stableKey: "route-image-1",
		localPath: IMAGE_PATH,
		contentType: "image/webp",
		width: 10,
		height: 10,
	});
}

function getImage(id: string, headers: Record<string, string> = {}): Promise<Response> {
	return app.handle(new Request(`http://localhost/images/${id}`, { headers }));
}

test("serves an image with immutable cache-control and accept-encoding vary on the dedupe-only route", async () => {
	await seedImage();

	const response = await getImage("route-image-1");

	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("image/webp");
	expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
	expect(response.headers.get("vary")).toBe("Origin, Accept-Encoding");
	expect(await response.text()).toBe(IMAGE_BODY);
});

test("answers 304 when a client revalidates an image with its etag on the dedupe-only route", async () => {
	await seedImage();
	const first = await getImage("route-image-1");
	const etag = first.headers.get("etag") ?? "";
	expect(first.status).toBe(200);
	expect(await first.text()).toBe(IMAGE_BODY);

	const response = await getImage("route-image-1", { "if-none-match": etag });

	expect(response.status).toBe(304);
	expect(response.headers.get("etag")).toBe(etag);
	expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
	expect(response.headers.get("vary")).toBe("Origin, Accept-Encoding");
	expect(await response.text()).toBe("");
});

test("answers 304 when the etag header name arrives in upper case", async () => {
	await seedImage();
	const first = await getImage("route-image-1");
	const etag = first.headers.get("etag") ?? "";
	expect(first.status).toBe(200);
	expect(await first.text()).toBe(IMAGE_BODY);

	const response = await getImage("route-image-1", { "IF-NONE-MATCH": etag });

	expect(response.status).toBe(304);
	expect(response.headers.get("etag")).toBe(etag);
	expect(await response.text()).toBe("");
});

test("keeps the accept-encoding vary on the not-found answer for a missing image on the dedupe-only route", async () => {
	await seedImage();

	const response = await getImage("missing");
	const body = (await response.json()) as { status: number; code: string; params: { entityType: string; entityId: string } };

	expect(response.status).toBe(404);
	expect(body.code).toBe("entity.not_found");
	expect(body.params).toEqual({ entityType: "Image", entityId: "missing" });
	expect(response.headers.get("vary")).toBe("Origin, Accept-Encoding");
});

test("runs the image handler once for five concurrent identical requests", async () => {
	await seedImage();
	let open!: () => void;
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	const original = imagesService.getOptimizedById.bind(imagesService);
	const lookups = stubMethod(imagesService, "getOptimizedById", async (...args: never[]) => {
		await gate;
		return await (original as (...inner: unknown[]) => Promise<unknown>)(...args);
	});
	stubs.push(lookups);

	const pending = [
		getImage("route-image-1"),
		getImage("route-image-1"),
		getImage("route-image-1"),
		getImage("route-image-1"),
		getImage("route-image-1"),
	];
	// One macrotask turn: every follower has joined the in-flight leader or has not.
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	open();
	const responses = await Promise.all(pending);

	expect(lookups.calls).toHaveLength(1);
	for (const response of responses) {
		expect(response.status).toBe(200);
		expect(response.headers.get("vary")).toBe("Origin, Accept-Encoding");
		expect(await response.text()).toBe(IMAGE_BODY);
	}
});
