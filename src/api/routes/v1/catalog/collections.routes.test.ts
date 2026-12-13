import { afterAll, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertCollections, insertMetadata, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { collectionRoutes } from "./collections.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(collectionRoutes);
const { client } = useTestDatabase();

afterAll(() => clearRateLimitBuckets());

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Film", type: "movie", releaseDate: "2026-01-01" });
	await insertCollections(client(), [
		{ id: "collection-1", stableKey: "collection-1", name: "Shelf One" },
		{ id: "collection-2", stableKey: "collection-2", name: "Shelf Two" },
	]);
	await client().insert(schema.metadataCollections).values({ metadataId: "title-1", collectionId: "collection-1", sortOrder: 0 });
	await client()
		.insert(schema.images)
		.values({ id: "img-1", stableKey: "img-1", localPath: "/img/member-poster.jpg", contentType: "image/jpeg" });
	await client().insert(schema.metadataImages).values({ metadataId: "title-1", imageId: "img-1", imageType: "poster" });
});

function collectionRequest(collectionId = "collection-1", query = ""): Request {
	return new Request(`http://localhost/collections/${collectionId}${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

interface CollectionBody {
	id: string;
	name: string;
	sortMode: string;
	actions?: { manage?: { allowed: boolean; reason?: string } };
	images?: Array<{ imageType: string; data: { id: string } | null }>;
}

test("a collection answers exactly its core row without actions or images", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(collectionRequest());
	const body = (await response.json()) as CollectionBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe("createdAt,id,name,sortMode,stableKey,updatedAt");
	expect(body.id).toBe("collection-1");
	expect(body.name).toBe("Shelf One");
	expect(body.sortMode).toBe("release_date");
});

test("include=actions adds the manage decision and refuses it without the permission", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(collectionRequest("collection-1", "?include=actions"));
	const body = (await response.json()) as CollectionBody;

	expect(response.status).toBe(200);
	expect(body.actions?.manage?.allowed).toBe(false);
	expect(body.actions?.manage?.reason).toBe("permission.denied");
	expect(body).not.toHaveProperty("images");
	expect(body).not.toHaveProperty("providers");
	expect(body).not.toHaveProperty("posterImages");
});

test("include=images adds the member poster the collection previews", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(collectionRequest("collection-1", "?include=images"));
	const body = (await response.json()) as CollectionBody;

	expect(response.status).toBe(200);
	expect(body.images).toHaveLength(1);
	expect(body.images?.[0]?.imageType).toBe("poster");
	expect(body.images?.[0]?.data?.id).toBe("img-1");
	expect(body).not.toHaveProperty("actions");
});

test("include=images leaves a collection without member posters imageless", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(collectionRequest("collection-2", "?include=images"));
	const body = (await response.json()) as CollectionBody;

	expect(response.status).toBe(200);
	expect(body.images).toEqual([]);
});

test("an unknown include name is refused with validation.invalid_include", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(collectionRequest("collection-1", "?include=secrets"));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});
