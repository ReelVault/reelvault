import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia, t } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { DomainError } from "@/utils/errors/domain.errors";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { createCatalogResourceRoutes, type ListIncludes } from "./create-catalog-resource.routes";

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
});

const widgetEntity = t.Object({
	id: t.String(),
	name: t.String(),
	hidden: t.Optional(t.String()),
	extra: t.Optional(t.String()),
});

const WIDGET_ROWS = [
	{ id: "w-1", name: "One", hidden: "h-1" },
	{ id: "w-2", name: "Two", hidden: "h-2" },
];

function widgetPage() {
	return {
		page: 1,
		limit: 2,
		total: 2,
		totalPages: 1,
		hasMore: false,
		data: WIDGET_ROWS.map((row) => ({ ...row })),
	};
}

type WidgetAugment = NonNullable<ListIncludes["augment"]>;

function widgetApp(prefix: string, augment: WidgetAugment) {
	const routes = createCatalogResourceRoutes({
		prefix,
		tag: "Widgets",
		name: "widget",
		service: {
			getAll: async () => widgetPage(),
			getById: async (id: string) => ({ id, name: "One", hidden: "h-1" }),
		},
		entity: widgetEntity,
		filters: t.Object({}),
		sorting: t.Object({}),
		params: t.Object({ widgetId: t.String() }),
		cacheMaxAge: { list: 60, detail: 120 },
		descriptions: { list: "List widgets.", detail: "Get a widget." },
		summaries: { list: "List widgets", detail: "Read one widget" },
		operationIds: { list: "listWidgets", detail: "getWidget" },
		detailIncludes: { names: ["extra"], prune: ["hidden"], response: widgetEntity, augment },
		listIncludes: { names: ["extra"], prune: ["hidden"], response: widgetEntity, augment },
	});

	return new Elysia().use(domainErrorsMiddleware).use(routes);
}

const syncAugment: WidgetAugment = (_row, included) => (included.has("extra") ? { extra: "added" } : {});
const asyncAugment: WidgetAugment = (_row, included) => Promise.resolve(included.has("extra") ? { extra: "added" } : {});

const augmentFailure = new DomainError("internal", "Widget augment failed", { code: "metadata.refresh_failed" });
const rejectingAugment: WidgetAugment = () => Promise.reject(augmentFailure);
const throwingAugment: WidgetAugment = () => {
	throw augmentFailure;
};

const syncApp = widgetApp("/widgets-sync", syncAugment);
const asyncApp = widgetApp("/widgets-async", asyncAugment);
const rejectingApp = widgetApp("/widgets-reject", rejectingAugment);
const throwingApp = widgetApp("/widgets-throw", throwingAugment);

function widgetRequest(path: string): Request {
	return new Request(`http://localhost${path}`, {
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
	});
}

interface WidgetListBody {
	data: Array<{ id: string; name: string; hidden?: string; extra?: string }>;
}

interface ErrorBody {
	code: string;
	statusCode: number;
}

test("a synchronous list augment adds its fragment to every row", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await syncApp.handle(widgetRequest("/widgets-sync?include=extra"));
	const body = (await response.json()) as WidgetListBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([
		{ id: "w-1", name: "One", extra: "added" },
		{ id: "w-2", name: "Two", extra: "added" },
	]);
});

test("a list without the include answers only the pruned row keys", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await syncApp.handle(widgetRequest("/widgets-sync"));
	const body = (await response.json()) as WidgetListBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([
		{ id: "w-1", name: "One" },
		{ id: "w-2", name: "Two" },
	]);
});

test("an asynchronous list augment adds its fragment to every row", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await asyncApp.handle(widgetRequest("/widgets-async?include=extra"));
	const body = (await response.json()) as WidgetListBody;

	expect(response.status).toBe(200);
	expect(body.data).toEqual([
		{ id: "w-1", name: "One", extra: "added" },
		{ id: "w-2", name: "Two", extra: "added" },
	]);
});

test("a rejecting list augment refuses the list with its error code", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await rejectingApp.handle(widgetRequest("/widgets-reject?include=extra"));
	const body = (await response.json()) as ErrorBody;

	expect(response.status).toBe(500);
	expect(body.code).toBe("metadata.refresh_failed");
	expect(body.statusCode).toBe(500);
});

test("a synchronously throwing list augment refuses the list with its error code", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await throwingApp.handle(widgetRequest("/widgets-throw?include=extra"));
	const body = (await response.json()) as ErrorBody;

	expect(response.status).toBe(500);
	expect(body.code).toBe("metadata.refresh_failed");
	expect(body.statusCode).toBe(500);
});

test("a synchronous detail augment adds its fragment to the entity", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await syncApp.handle(widgetRequest("/widgets-sync/w-1?include=extra"));
	const body = (await response.json()) as { id: string; name: string; hidden?: string; extra?: string };

	expect(response.status).toBe(200);
	expect(body).toEqual({ id: "w-1", name: "One", extra: "added" });
});

test("a rejecting detail augment refuses the entity with its error code", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await rejectingApp.handle(widgetRequest("/widgets-reject/w-1?include=extra"));
	const body = (await response.json()) as ErrorBody;

	expect(response.status).toBe(500);
	expect(body.code).toBe("metadata.refresh_failed");
	expect(body.statusCode).toBe(500);
});
