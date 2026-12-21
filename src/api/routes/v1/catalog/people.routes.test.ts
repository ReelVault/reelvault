import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { peopleService } from "@/services/catalog/people.service";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertGenres, insertPeople, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { genreRoutes } from "./genres.routes";
import { peopleRoutes } from "./people.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(peopleRoutes).use(genreRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

afterAll(() => clearRateLimitBuckets());

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await client().insert(schema.images).values({ id: "img-1", stableKey: "img-1", localPath: "/img/ann.jpg", contentType: "image/jpeg" });
	await insertPeople(client(), { id: "p-1", stableKey: "person:ann", name: "Ann", imageId: "img-1" });
	await insertGenres(client(), { id: "genre-1", stableKey: "genre-1", name: "Drama" });
});

function personRequest(personId = "p-1", query = ""): Request {
	return new Request(`http://localhost/people/${personId}${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

function peopleRequest(query = ""): Request {
	return new Request(`http://localhost/people${query}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

interface PersonBody {
	id: string;
	name: string;
	imageId: string | null;
	image?: { id: string; contentType: string } | null;
}

function refreshRequest(path: string, body?: unknown): Request {
	return new Request(`http://localhost${path}`, {
		method: "POST",
		headers: {
			authorization: "Bearer test",
			"x-profile-id": "profile-1",
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		body: body === undefined ? null : JSON.stringify(body),
	});
}

test("a person answers exactly its core row without the image", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(personRequest());
	const body = (await response.json()) as PersonBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe(
		"biography,birthday,createdAt,gender,id,imageId,knownCredits,name,popularity,stableKey,updatedAt",
	);
	expect(body.id).toBe("p-1");
	expect(body.name).toBe("Ann");
	expect(body.imageId).toBe("img-1");
});

test("include=image adds exactly the person's image", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(personRequest("p-1", "?include=image"));
	const body = (await response.json()) as PersonBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe(
		"biography,birthday,createdAt,gender,id,image,imageId,knownCredits,name,popularity,stableKey,updatedAt",
	);
	expect(body.image?.id).toBe("img-1");
	expect(body.image?.contentType).toBe("image/jpeg");
});

test("an unknown include name is refused with validation.invalid_include", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(personRequest("p-1", "?include=secrets"));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});

test("a person in the list answers exactly its core row without the image", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(peopleRequest());
	const body = (await response.json()) as { data: PersonBody[] };

	expect(response.status).toBe(200);
	expect(body.data.length).toBe(1);
	expect(
		Object.keys(body.data[0] ?? {})
			.toSorted()
			.join(","),
	).toBe("biography,birthday,createdAt,gender,id,imageId,knownCredits,name,popularity,stableKey,updatedAt");
	expect(body.data[0]?.id).toBe("p-1");
	expect(body.data[0]?.name).toBe("Ann");
	expect(body.data[0]?.imageId).toBe("img-1");
});

test("include=image adds exactly the person's image to each list row", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(peopleRequest("?include=image"));
	const body = (await response.json()) as { data: PersonBody[] };

	expect(response.status).toBe(200);
	expect(body.data.length).toBe(1);
	expect(
		Object.keys(body.data[0] ?? {})
			.toSorted()
			.join(","),
	).toBe("biography,birthday,createdAt,gender,id,image,imageId,knownCredits,name,popularity,stableKey,updatedAt");
	expect(body.data[0]?.image?.id).toBe("img-1");
	expect(body.data[0]?.image?.contentType).toBe("image/jpeg");
});

test("an unknown list include name is refused with validation.invalid_include", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(peopleRequest("?include=secrets"));
	const body = (await response.json()) as { code: string };

	expect(response.status).toBe(400);
	expect(body.code).toBe("validation.invalid_include");
});

test("a fields projection naming the image answers without the image unless include=image", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(personRequest("p-1", "?fields=id,name,image"));
	const body = (await response.json()) as PersonBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe("id,name");
	expect(body.name).toBe("Ann");
});

test("include=image adds the projected image subfields", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(personRequest("p-1", "?fields=id,name,image.id,image.contentType&include=image"));
	const body = (await response.json()) as PersonBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe("id,image,name");
	expect(
		Object.keys(body.image ?? {})
			.toSorted()
			.join(","),
	).toBe("contentType,id");
	expect(body.image?.id).toBe("img-1");
	expect(body.image?.contentType).toBe("image/jpeg");
});

test("include=image adds no image when fields leave it out", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(personRequest("p-1", "?fields=id,name&include=image"));
	const body = (await response.json()) as PersonBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe("id,name");
	expect(body.name).toBe("Ann");
});

test("a person without an image answers image null with include=image", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertPeople(client(), { id: "p-2", stableKey: "person:bob", name: "Bob" });

	const response = await app.handle(personRequest("p-2", "?include=image"));
	const body = (await response.json()) as PersonBody;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe(
		"biography,birthday,createdAt,gender,id,image,imageId,knownCredits,name,popularity,stableKey,updatedAt",
	);
	expect(body.imageId).toBeNull();
	expect(body.image).toBeNull();
});

test("a list fields projection naming the image answers without the image unless include=image", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(peopleRequest("?fields=id,name,image"));
	const body = (await response.json()) as { data: PersonBody[] };

	expect(response.status).toBe(200);
	expect(
		Object.keys(body.data[0] ?? {})
			.toSorted()
			.join(","),
	).toBe("id,name");
	expect(body.data[0]?.name).toBe("Ann");
});

test("a list row without an image answers image null with include=image", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertPeople(client(), { id: "p-2", stableKey: "person:bob", name: "Bob" });

	const response = await app.handle(peopleRequest("?fields=id,name,image&include=image"));
	const body = (await response.json()) as { data: PersonBody[] };

	expect(response.status).toBe(200);
	expect(body.data[0]?.image?.id).toBe("img-1");
	expect(body.data[1]?.name).toBe("Bob");
	expect(body.data[1]?.image).toBeNull();
});

test("a genre still answers its full row", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(
		new Request("http://localhost/genres/genre-1", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const body = (await response.json()) as { id: string; name: string };

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted().join(",")).toBe("createdAt,id,name,stableKey,updatedAt");
	expect(body.id).toBe("genre-1");
	expect(body.name).toBe("Drama");
});

test("an images-scope refresh calls refreshImage instead of refresh", async () => {
	stubs.push(stubSignedInSession("user-1", "admin"));
	const allRefresh = stubMethod(peopleService, "refresh", async () => await peopleService.getById("p-1"));
	const imageRefresh = stubMethod(peopleService, "refreshImage", async () => await peopleService.getById("p-1"));
	stubs.push(allRefresh, imageRefresh);

	const response = await app.handle(refreshRequest("/people/p-1/refresh", { scope: "images" }));
	const body = (await response.json()) as PersonBody;

	expect(response.status).toBe(200);
	expect(body.id).toBe("p-1");
	expect(imageRefresh.calls).toEqual([["p-1"]]);
	expect(allRefresh.calls).toEqual([]);
});

test("an all-scope refresh calls refresh instead of refreshImage", async () => {
	stubs.push(stubSignedInSession("user-1", "admin"));
	const allRefresh = stubMethod(peopleService, "refresh", async () => await peopleService.getById("p-1"));
	const imageRefresh = stubMethod(peopleService, "refreshImage", async () => await peopleService.getById("p-1"));
	stubs.push(allRefresh, imageRefresh);

	const response = await app.handle(refreshRequest("/people/p-1/refresh", { scope: "all" }));
	const body = (await response.json()) as PersonBody;

	expect(response.status).toBe(200);
	expect(body.id).toBe("p-1");
	expect(allRefresh.calls).toEqual([["p-1"]]);
	expect(imageRefresh.calls).toEqual([]);
});

test("the separate refresh-image route is gone", async () => {
	stubs.push(stubSignedInSession("user-1", "admin"));

	const response = await app.handle(refreshRequest("/people/p-1/refresh-image"));

	expect(response.status).toBe(404);
});
