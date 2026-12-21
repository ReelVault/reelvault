import { describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertGenres } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { upsertNamedEntities } from "./provider-entity-sync.writer";

const { client, sqlite } = useTestDatabase();

const STORED_AT_MS = 946_684_800_000;

function totalChanges(): number {
	const [row] = sqlite().query<{ n: number }, []>("SELECT total_changes() AS n").all();

	return row?.n ?? 0;
}

function storedGenreUpdatedAtMs(id: string): number {
	const [row] = sqlite().query<{ updatedAt: number }, [string]>("SELECT updated_at AS updatedAt FROM genres WHERE id = ?").all(id);

	// Timestamp columns store whole seconds; the seeded instants are whole seconds too.
	return row ? row.updatedAt * 1000 : -1;
}

describe("upsertNamedEntities", () => {
	test("returns every stored genre on an identical re-upsert without rewriting any row", async () => {
		await insertGenres(client(), [
			{
				id: "genre-action",
				stableKey: "v1:local:67656e7265:616374696f6e",
				name: "Action",
				createdAt: new Date(STORED_AT_MS),
				updatedAt: new Date(STORED_AT_MS),
			},
			{
				id: "genre-drama",
				stableKey: "v1:local:67656e7265:6472616d61",
				name: "Drama",
				createdAt: new Date(STORED_AT_MS),
				updatedAt: new Date(STORED_AT_MS),
			},
		]);
		const changesBefore = totalChanges();

		const rows = await upsertNamedEntities(schema.genres, [
			{ name: "Action", stableKey: "v1:local:67656e7265:616374696f6e" },
			{ name: "Drama", stableKey: "v1:local:67656e7265:6472616d61" },
		]);

		expect(rows.map((row) => row.id).toSorted()).toEqual(["genre-action", "genre-drama"]);
		expect(totalChanges() - changesBefore).toBe(0);
		expect(storedGenreUpdatedAtMs("genre-action")).toBe(STORED_AT_MS);
		expect(storedGenreUpdatedAtMs("genre-drama")).toBe(STORED_AT_MS);
	});

	test("touches updated_at but keeps the stored stable key when the incoming stable key differs", async () => {
		await insertGenres(client(), {
			id: "genre-action",
			stableKey: "stale-stable-key",
			name: "Action",
			createdAt: new Date(STORED_AT_MS),
			updatedAt: new Date(STORED_AT_MS),
		});
		const changesBefore = totalChanges();

		const rows = await upsertNamedEntities(schema.genres, [{ name: "Action", stableKey: "v1:local:67656e7265:616374696f6e" }]);

		expect(rows.map((row) => [row.id, row.name, row.stableKey])).toEqual([["genre-action", "Action", "stale-stable-key"]]);
		expect(totalChanges() - changesBefore).toBe(1);
		expect(storedGenreUpdatedAtMs("genre-action")).not.toBe(STORED_AT_MS);
	});

	test("returns the stored rows RETURNING skipped when a batch mixes stored and new genres", async () => {
		await insertGenres(client(), {
			id: "genre-action",
			stableKey: "v1:local:67656e7265:616374696f6e",
			name: "Action",
			createdAt: new Date(STORED_AT_MS),
			updatedAt: new Date(STORED_AT_MS),
		});
		const changesBefore = totalChanges();

		const rows = await upsertNamedEntities(schema.genres, [
			{ name: "Action", stableKey: "v1:local:67656e7265:616374696f6e" },
			{ name: "Drama", stableKey: "v1:local:67656e7265:6472616d61" },
		]);

		expect(rows.map((row) => row.name).toSorted()).toEqual(["Action", "Drama"]);
		expect(rows.find((row) => row.name === "Action")?.id).toBe("genre-action");
		expect(totalChanges() - changesBefore).toBe(1);
		expect(storedGenreUpdatedAtMs("genre-action")).toBe(STORED_AT_MS);
	});
});
