import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertCompanies, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { companiesRoutes } from "./companies.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(companiesRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

interface CompanyPage {
	data: Array<{ id?: string; name: string }>;
	hasMore: boolean;
	nextCursor?: string;
}

afterAll(() => clearRateLimitBuckets());
afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

beforeEach(async () => {
	clearRateLimitBuckets();
	stubs.push(stubSignedInSession("user-1"));
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	// Two companies share a creation time so the id tiebreaker has to carry the cursor across the tie.
	for (const [id, name, createdAt] of [
		["c-1", "Alpha", 1_700_000_001],
		["c-2", "Bravo", 1_700_000_002],
		["c-3", "Charlie", 1_700_000_002],
		["c-4", "Delta", 1_700_000_003],
		["c-5", "Echo", 1_700_000_004],
	] as const) {
		await insertCompanies(client(), { id, stableKey: id, name, createdAt: new Date(createdAt * 1000) });
	}
});

async function readPage(query: string): Promise<{ status: number; body: CompanyPage }> {
	const response = await app.handle(
		new Request(`http://localhost/companies?${query}`, { headers: { authorization: "Bearer test", "x-profile-id": "profile-1" } }),
	);

	return { status: response.status, body: await response.json() };
}

async function readAllByCursor(query: string): Promise<string[]> {
	const ids: string[] = [];
	let cursor: string | undefined;
	do {
		const { body } = await readPage(cursor === undefined ? query : `${query}&cursor=${cursor}`);
		ids.push(...body.data.flatMap((company) => (company.id === undefined ? [] : [company.id])));
		cursor = body.nextCursor;
	} while (cursor !== undefined);

	return ids;
}

test("walks every company once by cursor in ascending creation order, across a tie", async () => {
	expect(await readAllByCursor("limit=2&sortBy=createdAt&sortOrder=asc")).toEqual(["c-1", "c-2", "c-3", "c-4", "c-5"]);
});

test("walks every company once by cursor in descending creation order, across a tie", async () => {
	expect(await readAllByCursor("limit=2&sortBy=createdAt&sortOrder=desc")).toEqual(["c-5", "c-4", "c-3", "c-2", "c-1"]);
});

test("continues a name-only projection from the cursor of its first page and ends without a cursor", async () => {
	const first = await readPage("limit=4&sortBy=createdAt&sortOrder=asc&fields=name");
	const last = await readPage(`limit=4&sortBy=createdAt&sortOrder=asc&fields=name&cursor=${first.body.nextCursor}`);

	expect({ first: first.body.data, hasMore: first.body.hasMore, last: last.body.data, lastHasMore: last.body.hasMore }).toEqual({
		first: [{ name: "Alpha" }, { name: "Bravo" }, { name: "Charlie" }, { name: "Delta" }],
		hasMore: true,
		last: [{ name: "Echo" }],
		lastHasMore: false,
	});
	expect(last.body.nextCursor).toBeUndefined();
});

test("refuses a cursor that is not one of ours", async () => {
	const { status, body } = await readPage("limit=2&cursor=not-a-cursor");

	expect({ status, code: (body as unknown as { code: string }).code }).toEqual({ status: 400, code: "validation.invalid_cursor" });
});
