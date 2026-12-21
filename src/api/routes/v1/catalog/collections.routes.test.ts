import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertCollections, insertMetadata, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { collectionRoutes } from "./collections.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(collectionRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

function signIn(userId = "user-1", role = "user"): void {
	stubs.push(stubSignedInSession(userId, role));
}

afterAll(() => clearRateLimitBuckets());
afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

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
	actions?: { manage?: { allowed: boolean; code?: string } };
	images?: Array<{ imageType: string; data: { id: string } | null }>;
}

test("the collection list refuses an account with a restricted profile when no profile is selected", async () => {
	await insertUsers(client(), { id: "user-gated", name: "Gated", email: "gated@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-gated", userId: "user-gated", name: "Kids", pin: "stored-pin" });
	signIn("user-gated");

	const response = await app.handle(new Request("http://localhost/collections", { headers: { authorization: "Bearer test" } }));
	const body = (await response.json()) as { code?: string };

	expect(response.status).toBe(401);
	expect(body.code).toBe("auth.profile_required");
});

test("a collection answers exactly its core row without actions or images", async () => {
	signIn();

	const response = await app.handle(collectionRequest());
	const body = (await response.json()) as CollectionBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe("createdAt,id,name,sortMode,stableKey,updatedAt");
	expect(body.id).toBe("collection-1");
	expect(body.name).toBe("Shelf One");
	expect(body.sortMode).toBe("release_date");
});

test("include=actions adds the manage decision and refuses it without the permission", async () => {
	signIn();

	const response = await app.handle(collectionRequest("collection-1", "?include=actions"));
	const body = (await response.json()) as CollectionBody;

	expect(response.status).toBe(200);
	expect(body.actions?.manage?.allowed).toBe(false);
	expect(body.actions?.manage?.code).toBe("permission.denied");
	expect(body).not.toHaveProperty("images");
	expect(body).not.toHaveProperty("providers");
	expect(body).not.toHaveProperty("posterImages");
});

test("include=images adds the member poster the collection previews", async () => {
	signIn();

	const response = await app.handle(collectionRequest("collection-1", "?include=images"));
	const body = (await response.json()) as CollectionBody;

	expect(response.status).toBe(200);
	expect(body.images).toHaveLength(1);
	expect(body.images?.[0]?.imageType).toBe("poster");
	expect(body.images?.[0]?.data?.id).toBe("img-1");
	expect(body).not.toHaveProperty("actions");
});

test("include=images leaves a collection without member posters imageless", async () => {
	signIn();

	const response = await app.handle(collectionRequest("collection-2", "?include=images"));
	const body = (await response.json()) as CollectionBody;

	expect(response.status).toBe(200);
	expect(body.images).toEqual([]);
});

test("include=images still answers when fields projects the posters away", async () => {
	signIn();

	const response = await app.handle(collectionRequest("collection-1", "?fields=id,name&include=images"));
	const body = (await response.json()) as CollectionBody & { name: string };

	expect(response.status).toBe(200);
	expect(body.name).toBe("Shelf One");
	expect(body.images).toHaveLength(1);
	expect(body.images?.[0]?.data?.id).toBe("img-1");
	expect(body).not.toHaveProperty("posterImages");
});

test("include=images answers when fields projects only the poster previews", async () => {
	signIn();

	const response = await app.handle(collectionRequest("collection-1", "?fields=id,posterImages&include=images"));
	const body = (await response.json()) as CollectionBody;

	expect(response.status).toBe(200);
	expect(body.id).toBe("collection-1");
	expect(body.images).toHaveLength(1);
	expect(body.images?.[0]?.data?.id).toBe("img-1");
	expect(body).not.toHaveProperty("posterImages");
});

test("an unknown include name is refused with validation.invalid_include", async () => {
	signIn();

	const response = await app.handle(collectionRequest("collection-1", "?include=secrets"));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});

/** An administrator session, separate from the default viewer, for the write routes. */
async function signInAdmin(): Promise<void> {
	await client()
		.insert(schema.users)
		.values({ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	await client().insert(schema.profiles).values({ id: "profile-admin", userId: "admin-1", name: "Admin" });
	signIn("admin-1", "admin");
}

function adminRequest(path: string, method: string, body: unknown): Request {
	return new Request(`http://localhost${path}`, {
		method,
		headers: { authorization: "Bearer admin", "x-profile-id": "profile-admin", "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

test("an admin renames a collection through the top-level patch", async () => {
	await signInAdmin();

	const response = await app.handle(adminRequest("/collections/collection-1", "PATCH", { name: "Renamed" }));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ id: "collection-1", name: "Renamed" });
});

test("an admin renames a collection and receives only the fields the projection names", async () => {
	await signInAdmin();

	const response = await app.handle(adminRequest("/collections/collection-1?fields=id", "PATCH", { name: "Renamed" }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ id: "collection-1" });
});

test("an admin persists a manual order through the top-level put", async () => {
	await signInAdmin();

	const response = await app.handle(adminRequest("/collections/collection-1/order", "PUT", { metadataIds: ["title-1"] }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ success: true });
});

test("a non-admin is refused the collection writes", async () => {
	signIn();

	const response = await app.handle(
		new Request("http://localhost/collections/collection-1", {
			method: "PATCH",
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1", "content-type": "application/json" },
			body: JSON.stringify({ name: "Renamed" }),
		}),
	);

	expect(response.status).toBe(403);
});

test("include=providers,metadataCount adds the provider links and the member count", async () => {
	signIn();

	const response = await app.handle(collectionRequest("collection-1", "?include=providers,metadataCount"));
	const body = (await response.json()) as { providers?: unknown[]; metadataCount?: number };

	expect(response.status).toBe(200);
	expect(body.providers).toEqual([]);
	expect(body.metadataCount).toBe(1);
});
