import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { libraryWatcherService } from "@/services/libraries/watching/library-watcher.service";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertLibraries, selectLibraries } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { librariesRoutes } from "./libraries.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(librariesRoutes);
const db = useTestDatabase();
const stubs: MethodStub[] = [];
const tempDirs: string[] = [];

beforeEach(() => {
	clearRateLimitBuckets();
	invalidateResponseBodies();
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const dir of tempDirs.splice(0)) removeTreeSync(dir);
});

async function insertFilmyBajkiSeriale(): Promise<{ filmy: string; bajki: string; seriale: string }> {
	const [filmy, bajki, seriale] = await insertLibraries(db.client(), [
		{ name: "Filmy", type: "movies", sortOrder: 3 },
		{ name: "Bajki", type: "movies", sortOrder: 4 },
		{ name: "Seriale", type: "tv_shows", sortOrder: 5 },
	]);
	if (!(filmy && bajki && seriale)) throw new Error("Expected three library rows");

	return { filmy: filmy.id, bajki: bajki.id, seriale: seriale.id };
}

async function storedSortOrders(): Promise<Record<string, number>> {
	const rows = await selectLibraries(db.client());

	return Object.fromEntries(rows.map((row) => [row.name, row.sortOrder]));
}

function getLibraryNames(): Promise<Response> {
	return app.handle(new Request("http://localhost/libraries", { headers: { authorization: "Bearer test" } }));
}

function putOrder(libraryIds: string[]): Promise<Response> {
	return app.handle(
		new Request("http://localhost/libraries/order", {
			method: "PUT",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ libraryIds }),
		}),
	);
}

test("GET /libraries lists libraries by sort order, then by name", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertLibraries(db.client(), [
		{ name: "Komiksy", type: "movies", sortOrder: 2 },
		{ name: "Seriale", type: "tv_shows", sortOrder: 0 },
		{ name: "Bajki", type: "movies", sortOrder: 2 },
		{ name: "Filmy", type: "movies", sortOrder: 1 },
	]);

	const response = await getLibraryNames();

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ name: string }> };
	expect(body.data.map((library) => library.name)).toEqual(["Seriale", "Filmy", "Bajki", "Komiksy"]);
});

test("PUT /libraries/order stores each library's index as its sort order", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { filmy, bajki, seriale } = await insertFilmyBajkiSeriale();

	const response = await putOrder([seriale, filmy, bajki]);

	expect(response.status).toBe(204);
	expect(await storedSortOrders()).toEqual({ Seriale: 0, Filmy: 1, Bajki: 2 });
});

test("GET /libraries follows the order saved by PUT /libraries/order", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { filmy, bajki, seriale } = await insertFilmyBajkiSeriale();
	expect((await putOrder([seriale, bajki, filmy])).status).toBe(204);

	const response = await getLibraryNames();

	const body = (await response.json()) as { data: Array<{ name: string }> };
	expect(body.data.map((library) => library.name)).toEqual(["Seriale", "Bajki", "Filmy"]);
});

test("PUT /libraries/order refuses an unknown library and stores nothing", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { filmy, bajki } = await insertFilmyBajkiSeriale();

	const response = await putOrder([bajki, "library-does-not-exist", filmy]);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "library.order_unknown" });
	expect(await storedSortOrders()).toEqual({ Filmy: 3, Bajki: 4, Seriale: 5 });
});

test("PUT /libraries/order refuses a list that omits a library and stores nothing", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { filmy, bajki } = await insertFilmyBajkiSeriale();

	const response = await putOrder([bajki, filmy]);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "library.order_incomplete" });
	expect(await storedSortOrders()).toEqual({ Filmy: 3, Bajki: 4, Seriale: 5 });
});

test("PUT /libraries/order refuses a list that names a library twice and stores nothing", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const { filmy, bajki } = await insertFilmyBajkiSeriale();

	const response = await putOrder([filmy, filmy, bajki]);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "library.order_duplicate" });
	expect(await storedSortOrders()).toEqual({ Filmy: 3, Bajki: 4, Seriale: 5 });
});

test("a library created after a reorder is listed last", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-library-order-"));
	tempDirs.push(root);
	stubs.push(
		stubSignedInSession("admin-1", "admin"),
		stubMethod(libraryWatcherService, "syncWatchers", () => Promise.resolve()),
	);
	const { filmy, bajki, seriale } = await insertFilmyBajkiSeriale();
	expect((await putOrder([seriale, bajki, filmy])).status).toBe(204);

	const created = await app.handle(
		new Request("http://localhost/libraries", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ name: "Nowe", type: "movies", paths: [{ path: root }] }),
		}),
	);

	expect(created.status).toBe(201);
	const listed = (await (await getLibraryNames()).json()) as { data: Array<{ name: string }> };
	expect(listed.data.map((library) => library.name)).toEqual(["Seriale", "Bajki", "Filmy", "Nowe"]);
});

test("PUT /libraries/order is refused to a signed-in user who is not an administrator", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const { filmy, bajki, seriale } = await insertFilmyBajkiSeriale();

	const response = await putOrder([seriale, filmy, bajki]);

	expect(response.status).toBe(403);
	expect(await storedSortOrders()).toEqual({ Filmy: 3, Bajki: 4, Seriale: 5 });
});
