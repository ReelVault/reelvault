import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { SERVER_VERSION } from "@/config/version.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backfillDerivedColumns } from "./derived-columns-backfill.writer";

const db = useTestDatabase();

/** A title whose rating row says 8/10 while the stored derived value says 5. */
async function insertDriftedTitle(id: string): Promise<void> {
	await db.client().insert(schema.metadata).values({ id, stableKey: id, title: id, type: "movie", releaseDate: "2020-01-01" });
	await db.client().insert(schema.metadataRatings).values({ metadataId: id, source: "imdb", value: 8, maxValue: 10, votes: 1 });
	await db.sqlite().run("UPDATE metadata SET rating_value = 5 WHERE id = ?", [id]);
}

async function storedRatingValue(metadataId: string): Promise<number | null> {
	const [row] = await db
		.client()
		.select({ value: schema.metadata.ratingValue })
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId));

	return row?.value ?? null;
}

function markerValues(): string[] {
	const rows = db
		.sqlite()
		.query("SELECT value FROM system_settings WHERE key = ?")
		.all("system.derivedColumnsBackfilledAtVersion") as Array<{
		value: string;
	}>;

	return rows.map((row) => row.value);
}

describe("backfillDerivedColumns", () => {
	test("repairs drifted derived columns and records the running server version when no marker exists", async () => {
		await insertDriftedTitle("m-drift");

		await backfillDerivedColumns();

		expect(await storedRatingValue("m-drift")).toBe(8);
		expect(markerValues()).toEqual([SERVER_VERSION]);
	});

	test("leaves drifted derived columns untouched when the marker matches the running server version", async () => {
		await systemSettingsRepository.setMany([{ key: "system.derivedColumnsBackfilledAtVersion", value: SERVER_VERSION }]);
		await insertDriftedTitle("m-drift");

		await backfillDerivedColumns();

		expect(await storedRatingValue("m-drift")).toBe(5);
		expect(markerValues()).toEqual([SERVER_VERSION]);
	});

	test("repairs drifted derived columns and rewrites the marker when the marker names an older server version", async () => {
		await systemSettingsRepository.setMany([{ key: "system.derivedColumnsBackfilledAtVersion", value: "0.0.0" }]);
		await insertDriftedTitle("m-drift");

		await backfillDerivedColumns();

		expect(await storedRatingValue("m-drift")).toBe(8);
		expect(markerValues()).toEqual([SERVER_VERSION]);
	});

	test("does not record the marker when a backfill fails", async () => {
		const failure = new Error("backfill probe failed");
		const backfills: ReadonlyArray<() => Promise<void>> = [() => Promise.resolve(), () => Promise.reject(failure)];

		await expect(backfillDerivedColumns(backfills)).rejects.toBe(failure);
		expect(markerValues()).toEqual([]);
	});
});
