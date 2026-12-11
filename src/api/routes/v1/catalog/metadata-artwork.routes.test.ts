import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { imageUploadService } from "@/modules/images/image-upload.service";
import { providerService } from "@/plugins/capabilities/provider.service";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertMetadata, insertMetadataProviders, insertProviders, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRoutes } from "./metadata.routes";

const app = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(metadataRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

const JSON_HEADERS = { authorization: "Bearer test", "content-type": "application/json" };

async function seedTitleWithProvider(): Promise<void> {
	await insertUsers(client(), { id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	await insertMetadata(client(), { id: "m-1", stableKey: "m-1", title: "Movie", type: "movie", releaseDate: "2020-01-01" });
	const [provider] = await insertProviders(client(), { stableKey: "tmdb-1", name: "tmdb", entityType: "movie", externalId: "1" });
	if (!provider) throw new Error("Expected the provider insert to return a row");
	await insertMetadataProviders(client(), { metadataId: "m-1", providerId: provider.id });
}

function offerLogo(): void {
	stubs.push(
		stubMethod(providerService, "fetchImagesByProvider", () => Promise.resolve([{ type: "logo", url: "https://image.example/logo.png" }])),
	);
}

beforeEach(async () => {
	clearRateLimitBuckets();
	await seedTitleWithProvider();
	stubs.push(stubSignedInSession("admin-1", "admin"));
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	clearRateLimitBuckets();
});

test("the image-options route offers a provider logo", async () => {
	offerLogo();

	const response = await app.handle(new Request("http://localhost/v1/metadata/m-1/images/options", { headers: JSON_HEADERS }));
	const body = (await response.json()) as Array<{ type: string; url: string }>;

	expect(response.status).toBe(200);
	expect(body).toHaveLength(1);
	expect(body[0]).toMatchObject({ type: "logo", url: "https://image.example/logo.png" });
});

test("the select route accepts a logo the provider offers", async () => {
	offerLogo();
	stubs.push(stubMethod(imageProcessingService, "replaceMetadataImage", () => Promise.resolve()));

	const response = await app.handle(
		new Request("http://localhost/v1/metadata/m-1/images/select", {
			method: "POST",
			headers: JSON_HEADERS,
			body: JSON.stringify({ providerId: "tmdb", type: "logo", url: "https://image.example/logo.png" }),
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ success: true });
});

test("the select route still rejects an artwork type the catalog does not store", async () => {
	offerLogo();

	const response = await app.handle(
		new Request("http://localhost/v1/metadata/m-1/images/select", {
			method: "POST",
			headers: JSON_HEADERS,
			body: JSON.stringify({ providerId: "tmdb", type: "banner", url: "https://image.example/banner.jpg" }),
		}),
	);

	expect(response.status).toBe(400);
	expect(((await response.json()) as { code: string }).code).toBe("validation.invalid_request");
});

test("the upload route accepts a logo and keeps poster uploads working", async () => {
	stubs.push(
		stubMethod(imageUploadService, "upload", () => Promise.resolve({})),
		stubMethod(imageProcessingService, "replaceMetadataImageWithUpload", () => Promise.resolve()),
	);

	const ONE_PIXEL_PNG = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
		"base64",
	);

	async function upload(type: string): Promise<number> {
		const form = new FormData();
		form.set("type", type);
		form.set("file", new File([ONE_PIXEL_PNG], `${type}.png`, { type: "image/png" }));

		return (
			await app.handle(
				new Request("http://localhost/v1/metadata/m-1/images/upload", {
					method: "POST",
					headers: { authorization: "Bearer test" },
					body: form,
				}),
			)
		).status;
	}

	expect(await upload("logo")).toBe(200);
	expect(await upload("poster")).toBe(200);
	expect(await upload("clearlogo")).toBe(400);
});
