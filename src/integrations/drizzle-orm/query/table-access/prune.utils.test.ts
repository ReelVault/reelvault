import { describe, expect, test } from "bun:test";

import { asc } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { pruneBefore } from "./prune.utils";

const { client } = useTestDatabase();

const EXPIRED_AT = new Date(1_700_000_000_000);
const FRESH_AT = new Date(1_800_000_000_000);
const CUTOFF = new Date(1_750_000_000_000);

async function seedGenres(): Promise<void> {
	await client()
		.insert(schema.genres)
		.values([
			{ id: "expired-1", stableKey: "expired-1", name: "Expired 1", createdAt: EXPIRED_AT, updatedAt: EXPIRED_AT },
			{ id: "expired-2", stableKey: "expired-2", name: "Expired 2", createdAt: EXPIRED_AT, updatedAt: EXPIRED_AT },
			{ id: "expired-3", stableKey: "expired-3", name: "Expired 3", createdAt: EXPIRED_AT, updatedAt: EXPIRED_AT },
			{ id: "expired-4", stableKey: "expired-4", name: "Expired 4", createdAt: EXPIRED_AT, updatedAt: EXPIRED_AT },
			{ id: "expired-5", stableKey: "expired-5", name: "Expired 5", createdAt: EXPIRED_AT, updatedAt: EXPIRED_AT },
			{ id: "fresh-1", stableKey: "fresh-1", name: "Fresh 1", createdAt: FRESH_AT, updatedAt: FRESH_AT },
			{ id: "fresh-2", stableKey: "fresh-2", name: "Fresh 2", createdAt: FRESH_AT, updatedAt: FRESH_AT },
		]);
}

function pruneGenres(batchSize?: number): Promise<number> {
	return pruneBefore({
		table: schema.genres,
		column: schema.genres.createdAt,
		idColumn: schema.genres.id,
		cutoff: CUTOFF,
		batchSize,
	});
}

describe("pruneBefore", () => {
	test("deletes every expired row in batches and keeps the fresh ones", async () => {
		await seedGenres();

		const deleted = await pruneGenres(2);

		expect(deleted).toBe(5);
		const remaining = await client().select({ id: schema.genres.id }).from(schema.genres).orderBy(asc(schema.genres.id));
		expect(remaining.map((row) => row.id)).toEqual(["fresh-1", "fresh-2"]);
	});

	test("refuses a batch size that is not a positive whole number and deletes nothing", async () => {
		await seedGenres();

		for (const batchSize of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			await expect(pruneGenres(batchSize)).rejects.toMatchObject({ category: "internal", code: "table_access.prune_batch_size_invalid" });
		}

		const remaining = await client().select({ id: schema.genres.id }).from(schema.genres).orderBy(asc(schema.genres.id));
		expect(remaining.map((row) => row.id)).toEqual(["expired-1", "expired-2", "expired-3", "expired-4", "expired-5", "fresh-1", "fresh-2"]);
	});
});
