import { describe, expect, test } from "bun:test";

import { and, eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { seedCastTitle } from "../../../../tests/helpers/summary.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backfillCastOrder, refreshCastOrder } from "./cast-order.writer";

const db = useTestDatabase();

function storedCastOrder(metadataId: string): number {
	const row = db.sqlite().query("SELECT cast_order AS value FROM metadata WHERE id = ?").get(metadataId) as { value: number } | undefined;
	if (!row) throw new Error(`metadata ${metadataId} is missing`);

	return row.value;
}

async function forceStoredCastOrder(metadataId: string, value: number): Promise<void> {
	await db.client().update(schema.metadata).set({ castOrder: value }).where(eq(schema.metadata.id, metadataId));
}

describe("refreshCastOrder", () => {
	test("follows the smallest credit order as cast rows are added and removed", async () => {
		await seedCastTitle(db.client(), "m-1", [
			{ personId: "person-a", sortOrder: 3 },
			{ personId: "person-b", sortOrder: 1 },
		]);

		await refreshCastOrder(["m-1"]);
		expect(storedCastOrder("m-1")).toBe(1);

		await db
			.client()
			.delete(schema.metadataCast)
			.where(and(eq(schema.metadataCast.metadataId, "m-1"), eq(schema.metadataCast.personId, "person-b")));
		await refreshCastOrder(["m-1"]);
		expect(storedCastOrder("m-1")).toBe(3);
	});

	test("maps an unranked credit to the 9999 sentinel", async () => {
		await seedCastTitle(db.client(), "m-1", [{ personId: "person-a", sortOrder: -1 }]);

		await refreshCastOrder(["m-1"]);

		expect(storedCastOrder("m-1")).toBe(9_999);
	});

	test("stores the sentinel when the title has no cast", async () => {
		await seedCastTitle(db.client(), "m-empty", []);
		await forceStoredCastOrder("m-empty", 4);

		await refreshCastOrder(["m-empty"]);

		expect(storedCastOrder("m-empty")).toBe(9_999);
	});
});

describe("backfillCastOrder", () => {
	test("repairs a stale order and leaves a correct one unchanged", async () => {
		await seedCastTitle(db.client(), "m-stale", [{ personId: "person-a", sortOrder: 2 }]);
		await seedCastTitle(db.client(), "m-clean", [{ personId: "person-b", sortOrder: 5 }]);
		await seedCastTitle(db.client(), "m-empty", []);
		await forceStoredCastOrder("m-stale", 9_999);
		await forceStoredCastOrder("m-empty", 7);

		await backfillCastOrder();

		expect(storedCastOrder("m-stale")).toBe(2);
		expect(storedCastOrder("m-clean")).toBe(5);
		expect(storedCastOrder("m-empty")).toBe(9_999);
	});

	test("issues no UPDATE statement on a second boot", async () => {
		await seedCastTitle(db.client(), "m-1", [{ personId: "person-a", sortOrder: 0 }]);
		await backfillCastOrder();

		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		try {
			await backfillCastOrder();
		} finally {
			queries.restore();
		}

		expect(queries.calls.filter(([sql]) => String(sql).toLowerCase().startsWith("update"))).toEqual([]);
	});
});
