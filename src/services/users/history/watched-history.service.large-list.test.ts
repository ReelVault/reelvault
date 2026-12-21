// awaits: sequential-file — the profile policy and history rows are written before each read
import { afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";

import { clearPolicyState, insertPolicyProfiles } from "../../../../tests/helpers/kids-policy.fixture";
import { insertLargeWatchedHistory, LARGE_LIST_SIZE } from "../../../../tests/helpers/large-list.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { watchedHistoryService } from "./watched-history.service";

const { client } = useTestDatabase();
const PAGE_LIMIT = 50;
/** Half of the fixture is PG (allowed by the Kids policy), half is R. */
const ALLOWED_TOTAL = 5_300;

beforeEach(async () => {
	clearCountCache();
	await insertPolicyProfiles(client());
});

afterEach(() => {
	clearPolicyState();
	clearCountCache();
});

test("a restricted history pages past the old offset ceiling on the cursor and offset paths", async () => {
	await insertLargeWatchedHistory(client(), ["profile-kids"]);

	const first = await watchedHistoryService.getAll({ limit: PAGE_LIMIT }, "profile-kids");

	expect(first.total).toBe(ALLOWED_TOTAL);
	expect(first.data).toHaveLength(PAGE_LIMIT);
	expect(first.data.every((row) => row.metadata.contentRating === "PG")).toBeTrue();

	const next = await watchedHistoryService.getAll({ limit: PAGE_LIMIT, cursor: first.nextCursor }, "profile-kids");

	expect(next.total).toBe(ALLOWED_TOTAL);
	expect(next.data).toHaveLength(PAGE_LIMIT);
	expect(next.data.every((row) => row.metadata.contentRating === "PG")).toBeTrue();
	const firstPageIds = new Set(first.data.map((row) => row.id));
	expect(next.data.filter((row) => firstPageIds.has(row.id))).toEqual([]);

	const offsetPage = await watchedHistoryService.getAll(
		{ page: 2, limit: PAGE_LIMIT, sortBy: "watchedAt", sortOrder: "asc" },
		"profile-kids",
	);

	expect(offsetPage.total).toBe(ALLOWED_TOTAL);
	expect(offsetPage.data).toHaveLength(PAGE_LIMIT);
	expect(offsetPage.data.every((row) => row.metadata.contentRating === "PG")).toBeTrue();
});

test("an unrestricted history still sees every stored play", async () => {
	await insertLargeWatchedHistory(client(), ["profile-adult"]);

	const page = await watchedHistoryService.getAll({ limit: PAGE_LIMIT }, "profile-adult");

	expect(page.total).toBe(LARGE_LIST_SIZE);
	expect(page.data).toHaveLength(PAGE_LIMIT);
});

test("a total cached before the ceiling was applied is not reused after the policy changes", async () => {
	await insertLargeWatchedHistory(client(), ["profile-adult"]);
	expect((await watchedHistoryService.getAll({ limit: PAGE_LIMIT }, "profile-adult")).total).toBe(LARGE_LIST_SIZE);

	await client().update(schema.profiles).set({ policyId: "policy-kids" }).where(eq(schema.profiles.id, "profile-adult"));
	profilesRepository.invalidateCached("profile-adult");

	expect((await watchedHistoryService.getAll({ limit: PAGE_LIMIT }, "profile-adult")).total).toBe(ALLOWED_TOTAL);
});
