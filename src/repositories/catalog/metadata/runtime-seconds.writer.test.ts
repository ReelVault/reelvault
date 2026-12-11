import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { seedRuntimeTitle } from "../../../../tests/helpers/summary.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backfillRuntimeSeconds, refreshRuntimeSeconds } from "./runtime-seconds.writer";

const db = useTestDatabase();

function storedRuntime(metadataId: string): number | null {
	const row = db.sqlite().query("SELECT runtime_seconds AS value FROM metadata WHERE id = ?").get(metadataId) as
		| { value: number | null }
		| undefined;

	return row?.value ?? null;
}

async function forceStoredRuntime(metadataId: string, value: number | null): Promise<void> {
	await db.client().update(schema.metadata).set({ runtimeSeconds: value }).where(eq(schema.metadata.id, metadataId));
}

describe("refreshRuntimeSeconds", () => {
	test("stores the longest linked file and falls back to the next longest after it is removed", async () => {
		await seedRuntimeTitle(db.client(), "m-1", [
			{ id: "f-short", duration: 1_200 },
			{ id: "f-long", duration: 7_200 },
		]);

		await refreshRuntimeSeconds(["m-1"]);
		expect(storedRuntime("m-1")).toBe(7_200);

		await db.client().delete(schema.mediaFiles).where(eq(schema.mediaFiles.id, "f-long"));
		await refreshRuntimeSeconds(["m-1"]);
		expect(storedRuntime("m-1")).toBe(1_200);

		await db.client().delete(schema.mediaFiles).where(eq(schema.mediaFiles.id, "f-short"));
		await refreshRuntimeSeconds(["m-1"]);
		expect(storedRuntime("m-1")).toBeNull();
	});

	test("changes no row when the stored runtime already matches the linked files", async () => {
		await seedRuntimeTitle(db.client(), "m-1", [{ id: "f-long", duration: 7_200 }]);
		await refreshRuntimeSeconds(["m-1"]);
		const changesBefore = (db.sqlite().query("SELECT total_changes() AS n").get() as { n: number }).n;

		await refreshRuntimeSeconds(["m-1"]);

		expect((db.sqlite().query("SELECT total_changes() AS n").get() as { n: number }).n).toBe(changesBefore);
		expect(storedRuntime("m-1")).toBe(7_200);
	});

	test("clears a stale runtime when no linked file has a duration", async () => {
		await seedRuntimeTitle(db.client(), "m-1", [{ id: "f-unknown", duration: null }]);
		await forceStoredRuntime("m-1", 5_000);

		await refreshRuntimeSeconds(["m-1"]);

		expect(storedRuntime("m-1")).toBeNull();
	});
});

describe("backfillRuntimeSeconds", () => {
	test("repairs NULL and stale runtimes and clears a value with no linked file", async () => {
		await seedRuntimeTitle(db.client(), "m-missing", [{ id: "f-missing", duration: 3_600 }]);
		await seedRuntimeTitle(db.client(), "m-stale", [{ id: "f-stale", duration: 5_400 }]);
		await seedRuntimeTitle(db.client(), "m-empty", []);
		await forceStoredRuntime("m-stale", 60);
		await forceStoredRuntime("m-empty", 90);

		await backfillRuntimeSeconds();

		expect(storedRuntime("m-missing")).toBe(3_600);
		expect(storedRuntime("m-stale")).toBe(5_400);
		expect(storedRuntime("m-empty")).toBeNull();
	});

	test("issues no UPDATE statement on a second boot", async () => {
		await seedRuntimeTitle(db.client(), "m-1", [{ id: "f-1", duration: 3_600 }]);
		await backfillRuntimeSeconds();

		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		try {
			await backfillRuntimeSeconds();
		} finally {
			queries.restore();
		}

		expect(queries.calls.filter(([sql]) => String(sql).toLowerCase().startsWith("update"))).toEqual([]);
	});
});
