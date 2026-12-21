import { expect, test } from "bun:test";

import { createProviderStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";

import { insertProviders } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { providersRepository } from "./providers.repository";

const { client, sqlite } = useTestDatabase();

const STORED_AT_MS = 946_684_800_000;

function totalChanges(): number {
	const [row] = sqlite().query<{ n: number }, []>("SELECT total_changes() AS n").all();

	return row?.n ?? 0;
}

function storedProviderUpdatedAtMs(id: string): number {
	const [row] = sqlite().query<{ updatedAt: number }, [string]>("SELECT updated_at AS updatedAt FROM providers WHERE id = ?").all(id);

	// Timestamp columns store whole seconds; the seeded instants are whole seconds too.
	return row ? row.updatedAt * 1000 : -1;
}

test("providersRepository.upsertByStableKey returns every stored provider on an identical re-upsert without rewriting any row", async () => {
	await insertProviders(client(), [
		{
			id: "provider-one",
			stableKey: createProviderStableKey({ providerName: "TMDB", entityType: "genre", externalId: "ext-1" }),
			name: "TMDB",
			entityType: "genre",
			externalId: "ext-1",
			createdAt: new Date(STORED_AT_MS),
			updatedAt: new Date(STORED_AT_MS),
		},
		{
			id: "provider-two",
			stableKey: createProviderStableKey({ providerName: "TMDB", entityType: "genre", externalId: "ext-2" }),
			name: "TMDB",
			entityType: "genre",
			externalId: "ext-2",
			createdAt: new Date(STORED_AT_MS),
			updatedAt: new Date(STORED_AT_MS),
		},
	]);
	const changesBefore = totalChanges();

	const rows = await providersRepository.upsertByStableKey([
		{
			stableKey: createProviderStableKey({ providerName: "TMDB", entityType: "genre", externalId: "ext-1" }),
			name: "TMDB",
			entityType: "genre",
			externalId: "ext-1",
		},
		{
			stableKey: createProviderStableKey({ providerName: "TMDB", entityType: "genre", externalId: "ext-2" }),
			name: "TMDB",
			entityType: "genre",
			externalId: "ext-2",
		},
	]);

	expect(rows.map((row) => row.id).toSorted()).toEqual(["provider-one", "provider-two"]);
	expect(totalChanges() - changesBefore).toBe(0);
	expect(storedProviderUpdatedAtMs("provider-one")).toBe(STORED_AT_MS);
	expect(storedProviderUpdatedAtMs("provider-two")).toBe(STORED_AT_MS);
});

test("providersRepository.upsertByStableKey updates the stored provider name when a re-upsert carries a different spelling under the same stable key", async () => {
	await insertProviders(client(), {
		id: "provider-one",
		stableKey: createProviderStableKey({ providerName: "TMDB", entityType: "genre", externalId: "ext-1" }),
		name: "TMDB",
		entityType: "genre",
		externalId: "ext-1",
		createdAt: new Date(STORED_AT_MS),
		updatedAt: new Date(STORED_AT_MS),
	});

	const rows = await providersRepository.upsertByStableKey([
		{
			stableKey: createProviderStableKey({ providerName: "Tmdb", entityType: "genre", externalId: "ext-1" }),
			name: "Tmdb",
			entityType: "genre",
			externalId: "ext-1",
		},
	]);

	expect(rows.map((row) => [row.id, row.name])).toEqual([["provider-one", "Tmdb"]]);
	expect(storedProviderUpdatedAtMs("provider-one")).not.toBe(STORED_AT_MS);
});

test("providersRepository.upsertByStableKey returns the stored rows RETURNING skipped when a batch mixes stored and new providers", async () => {
	await insertProviders(client(), {
		id: "provider-stored",
		stableKey: createProviderStableKey({ providerName: "TMDB", entityType: "genre", externalId: "ext-1" }),
		name: "TMDB",
		entityType: "genre",
		externalId: "ext-1",
		createdAt: new Date(STORED_AT_MS),
		updatedAt: new Date(STORED_AT_MS),
	});

	const rows = await providersRepository.upsertByStableKey([
		{
			stableKey: createProviderStableKey({ providerName: "TMDB", entityType: "genre", externalId: "ext-1" }),
			name: "TMDB",
			entityType: "genre",
			externalId: "ext-1",
		},
		{
			stableKey: createProviderStableKey({ providerName: "TMDB", entityType: "genre", externalId: "ext-new" }),
			name: "TMDB",
			entityType: "genre",
			externalId: "ext-new",
		},
	]);

	expect(rows.map((row) => row.externalId).toSorted()).toEqual(["ext-1", "ext-new"]);
	expect(rows.find((row) => row.externalId === "ext-1")?.id).toBe("provider-stored");
	expect(storedProviderUpdatedAtMs("provider-stored")).toBe(STORED_AT_MS);
});

test("providersRepository.upsertByStableKey returns every provider when an identical batch spans more than one upsert chunk", async () => {
	const seeded = Array.from({ length: 2001 }, (_, index) => {
		const externalId = `ext-${index}`;
		let id = `provider-${index}`;
		if (index === 0) id = "provider-first";
		if (index === 2000) id = "provider-last";

		return {
			id,
			stableKey: createProviderStableKey({ providerName: "TMDB", entityType: "genre", externalId }),
			name: "TMDB",
			entityType: "genre" as const,
			externalId,
			createdAt: new Date(STORED_AT_MS),
			updatedAt: new Date(STORED_AT_MS),
		};
	});
	await insertProviders(client(), seeded);
	const changesBefore = totalChanges();

	const rows = await providersRepository.upsertByStableKey(
		seeded.map(({ stableKey, name, entityType, externalId }) => ({ stableKey, name, entityType, externalId })),
	);

	expect(rows).toHaveLength(2001);
	expect(rows.some((row) => row.id === "provider-first")).toBe(true);
	expect(rows.some((row) => row.id === "provider-last")).toBe(true);
	expect(totalChanges() - changesBefore).toBe(0);
});
