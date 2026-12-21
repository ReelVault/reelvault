import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { parseFieldsForRead } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { collectionRepository } from "./collections.repository";

describe("collectionRepository minimum metadata threshold", () => {
	let tempDir: string;
	let factory: DatabaseFactory;
	const spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-collections-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"));
		factory.migrate();
		spies.push(spyOn(databaseFactory, "getClient").mockImplementation((options) => factory.getClient(options)));
	});

	afterEach(() => {
		setSystemTime();
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory.shutdown();
		removeTreeSync(tempDir);
	});

	async function seedCollection(id: string, titleCount: number) {
		const db = factory.getClient();
		await db.insert(schema.collections).values({ id, stableKey: id, name: id });

		for (let index = 0; index < titleCount; index++) {
			const [row] = await db
				.insert(schema.metadata)
				.values({ stableKey: `${id}-${index}`, title: `${id} ${index}`, type: "movie", releaseDate: "2001-01-01", overview: "Overview" })
				.returning({ id: schema.metadata.id });
			if (!row) throw new Error("metadata insert returned no row");
			await db.insert(schema.metadataCollections).values({ metadataId: row.id, collectionId: id, sortOrder: index });
		}
	}

	// The name filter matches by substring, so the second collection falls inside the first query.
	test("reads the qualifying total from the page statement on every call", async () => {
		const name = `page-total-${crypto.randomUUID()}`;
		await seedCollection(name, 1);
		const query = { limit: 24, minItems: 1, name };
		expect((await collectionRepository.findPage(query)).total).toBe(1);

		await seedCollection(`${name}-second`, 1);
		expect((await collectionRepository.findPage(query)).total).toBe(2);
	});
});

describe("collectionRepository poster previews", () => {
	let tempDir: string;
	let factory: DatabaseFactory;
	const spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-collection-previews-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"));
		factory.migrate();
		spies.push(spyOn(databaseFactory, "getClient").mockImplementation((options) => factory.getClient(options)));
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory.shutdown();
		removeTreeSync(tempDir);
	});

	test("serves previews from the cache until a write flushes list bodies", async () => {
		const collectionId = `shelf-${Math.random().toString(36).slice(2)}`;
		const firstTitleId = await seedPosterShelf(factory, collectionId);

		expect((await collectionRepository.findByIdForRead(collectionId))?.posterImages).toEqual([]);

		// A direct insert skips the write path's invalidation, so the cached preview holds.
		await insertPoster(factory.getClient(), firstTitleId);
		expect((await collectionRepository.findByIdForRead(collectionId))?.posterImages).toEqual([]);

		invalidateResponseBodies();
		const posters = (await collectionRepository.findByIdForRead(collectionId))?.posterImages ?? [];
		expect(posters.map((poster) => poster.imageId)).toEqual([`poster-${firstTitleId}`]);
	});

	test("a read naming no relations answers only the named fields", async () => {
		const collectionId = `shelf-${Math.random().toString(36).slice(2)}`;
		await seedPosterShelf(factory, collectionId);

		const collection = await collectionRepository.findByIdForRead(collectionId, { fields: "id,name" });

		expect(
			Object.keys(collection ?? {})
				.toSorted()
				.join(","),
		).toBe("id,name");
		expect(collection?.name).toBe(collectionId);
	});

	test("does not cache previews read inside a transaction that rolls back", async () => {
		const rollback = new Error("roll back");
		const collectionId = `shelf-${Math.random().toString(36).slice(2)}`;
		const firstTitleId = await seedPosterShelf(factory, collectionId);

		await expect(
			factory.transaction(async (tx) => {
				await insertPoster(tx, firstTitleId);
				const inside = await collectionRepository.findById({ primaryId: collectionId, fields: parseFieldsForRead(), tx });
				expect(inside?.posterImages).toHaveLength(1);

				throw rollback;
			}),
		).rejects.toBe(rollback);

		expect((await collectionRepository.findByIdForRead(collectionId))?.posterImages).toEqual([]);
	});
});

// Collection ids are process-global cache keys, so each test uses its own.
// Returns the id of the collection's first title.
async function seedPosterShelf(factory: DatabaseFactory, collectionId: string): Promise<string> {
	const db = factory.getClient();
	await db.insert(schema.collections).values({ id: collectionId, stableKey: collectionId, name: collectionId });

	let firstTitleId: string | undefined;
	for (let index = 0; index < 2; index++) {
		const [row] = await db
			.insert(schema.metadata)
			.values({
				stableKey: `${collectionId}-${index}`,
				title: `${collectionId} ${index}`,
				type: "movie",
				releaseDate: "2001-01-01",
				overview: "Overview",
			})
			.returning({ id: schema.metadata.id });
		if (!row) throw new Error("metadata insert returned no row");
		await db.insert(schema.metadataCollections).values({ metadataId: row.id, collectionId, sortOrder: index });
		firstTitleId ??= row.id;
	}
	if (!firstTitleId) throw new Error("seed produced no titles");

	return firstTitleId;
}

async function insertPoster(db: DatabaseTransaction, metadataId: string) {
	const imageId = `poster-${metadataId}`;
	await db.insert(schema.images).values({ id: imageId, stableKey: imageId, localPath: `/${imageId}.png`, contentType: "image/png" });
	await db.insert(schema.metadataImages).values({ metadataId, imageId, imageType: "poster" });
}

describe("collectionRepository suppressed relations", () => {
	let tempDir: string;
	let factory: DatabaseFactory;
	const spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-collection-suppressed-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"));
		factory.migrate();
		spies.push(spyOn(databaseFactory, "getClient").mockImplementation((options) => factory.getClient(options)));
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory.shutdown();
		removeTreeSync(tempDir);
	});

	test("a read suppressing every relation skips providers, count and posters", async () => {
		const collectionId = `shelf-${Math.random().toString(36).slice(2)}`;
		const firstTitleId = await seedPosterShelf(factory, collectionId);
		await insertPoster(factory.getClient(), firstTitleId);
		const db = factory.getClient();
		await db
			.insert(schema.providers)
			.values({ id: "provider-1", stableKey: "provider-1", name: "Provider One", entityType: "collection", externalId: "ext-1" });
		await db.insert(schema.collectionProviders).values({ collectionId, providerId: "provider-1" });

		const full = await collectionRepository.findByIdForRead(collectionId);
		expect(full?.metadataCount).toBe(2);
		expect(full?.providers.map((provider) => provider.name)).toEqual(["Provider One"]);
		expect(full?.posterImages.map((poster) => poster.imageId)).toEqual([`poster-${firstTitleId}`]);

		const suppressed = await collectionRepository.findByIdForRead(collectionId, undefined, {
			includeProviders: false,
			includeMetadataCount: false,
			includePosterImages: false,
		});
		expect(suppressed?.providers).toEqual([]);
		expect(suppressed?.metadataCount).toBe(0);
		expect(suppressed?.posterImages).toEqual([]);
	});

	test("a posters-only suppressed read keeps posters and drops providers and count", async () => {
		const collectionId = `shelf-${Math.random().toString(36).slice(2)}`;
		const firstTitleId = await seedPosterShelf(factory, collectionId);
		await insertPoster(factory.getClient(), firstTitleId);
		const db = factory.getClient();
		await db
			.insert(schema.providers)
			.values({ id: "provider-2", stableKey: "provider-2", name: "Provider Two", entityType: "collection", externalId: "ext-2" });
		await db.insert(schema.collectionProviders).values({ collectionId, providerId: "provider-2" });

		const collection = await collectionRepository.findByIdForRead(collectionId, undefined, {
			includeProviders: false,
			includeMetadataCount: false,
			includePosterImages: true,
		});

		expect(collection?.posterImages.map((poster) => poster.imageId)).toEqual([`poster-${firstTitleId}`]);
		expect(collection?.providers).toEqual([]);
		expect(collection?.metadataCount).toBe(0);
	});
});

const MANUAL_ORDER_COLLECTION_ID = "manual-order-collection";

// Titles start at sentinel orders (900000 + index) far from every position
// an order under test assigns, so an untouched title is visible as such.
async function seedManualOrderTitles(factory: DatabaseFactory, titleCount: number): Promise<void> {
	const db = factory.getClient();
	await db
		.insert(schema.collections)
		.values({ id: MANUAL_ORDER_COLLECTION_ID, stableKey: MANUAL_ORDER_COLLECTION_ID, name: MANUAL_ORDER_COLLECTION_ID });

	for (let start = 0; start < titleCount; start += 200) {
		const part = Array.from({ length: Math.min(200, titleCount - start) }, (_, offset) => {
			const index = start + offset;
			return {
				id: `manual-${index}`,
				stableKey: `manual-${index}`,
				title: `Manual ${index}`,
				type: "movie" as const,
				releaseDate: "2001-01-01",
				overview: "Overview",
			};
		});
		await db.insert(schema.metadata).values(part);
		await db
			.insert(schema.metadataCollections)
			.values(
				part.map((row, offset) => ({ metadataId: row.id, collectionId: MANUAL_ORDER_COLLECTION_ID, sortOrder: 900000 + start + offset })),
			);
	}
}

/** Stored sort orders by metadata id for the seeded manual-order collection. */
async function readManualOrderSortOrders(factory: DatabaseFactory): Promise<Record<string, number>> {
	const rows = await factory.getClient().select().from(schema.metadataCollections);
	return Object.fromEntries(
		rows.filter((row) => row.collectionId === MANUAL_ORDER_COLLECTION_ID).map((row) => [row.metadataId, row.sortOrder]),
	);
}

const manualInOrder = (count: number): string[] => Array.from({ length: count }, (_, index) => `manual-${index}`);
const manualReversedOrder = (count: number): string[] => Array.from({ length: count }, (_, index) => `manual-${count - 1 - index}`);

describe("collectionRepository manual order", () => {
	let tempDir: string;
	let factory: DatabaseFactory;
	const spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-manual-order-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"));
		factory.migrate();
		spies.push(
			spyOn(databaseFactory, "getClient").mockImplementation((options) => factory.getClient(options)),
			spyOn(databaseFactory, "transaction").mockImplementation((callback, options) => factory.transaction(callback, options)),
			spyOn(databaseFactory, "runWrite").mockImplementation((write) => factory.runWrite(write)),
		);
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory.shutdown();
		removeTreeSync(tempDir);
	});

	test("writes nothing for an empty order", async () => {
		await seedManualOrderTitles(factory, 3);

		await collectionRepository.updateManualOrder({ collectionId: MANUAL_ORDER_COLLECTION_ID, metadataIds: [] });

		expect(await readManualOrderSortOrders(factory)).toEqual({ "manual-0": 900000, "manual-1": 900001, "manual-2": 900002 });
	});

	test("writes the single listed title at position zero", async () => {
		await seedManualOrderTitles(factory, 3);

		await collectionRepository.updateManualOrder({ collectionId: MANUAL_ORDER_COLLECTION_ID, metadataIds: ["manual-1"] });

		expect(await readManualOrderSortOrders(factory)).toEqual({ "manual-0": 900000, "manual-1": 0, "manual-2": 900002 });
	});

	test("writes every title in a 101-title order across the chunk boundary", async () => {
		await seedManualOrderTitles(factory, 102);

		await collectionRepository.updateManualOrder({ collectionId: MANUAL_ORDER_COLLECTION_ID, metadataIds: manualReversedOrder(101) });

		const orders = await readManualOrderSortOrders(factory);
		expect(orders["manual-0"]).toBe(100);
		expect(orders["manual-1"]).toBe(99);
		expect(orders["manual-99"]).toBe(1);
		expect(orders["manual-100"]).toBe(0);
		expect(orders["manual-101"]).toBe(900101);
	});

	test("keeps the first position for a title repeated within one block", async () => {
		await seedManualOrderTitles(factory, 3);

		await collectionRepository.updateManualOrder({
			collectionId: MANUAL_ORDER_COLLECTION_ID,
			metadataIds: ["manual-2", "manual-0", "manual-2", "manual-1", "manual-0"],
		});

		expect(await readManualOrderSortOrders(factory)).toEqual({ "manual-0": 1, "manual-1": 3, "manual-2": 0 });
	});
});

describe("collectionRepository manual order blocks and transactions", () => {
	let tempDir: string;
	let factory: DatabaseFactory;
	const spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-manual-order-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"));
		factory.migrate();
		spies.push(
			spyOn(databaseFactory, "getClient").mockImplementation((options) => factory.getClient(options)),
			spyOn(databaseFactory, "transaction").mockImplementation((callback, options) => factory.transaction(callback, options)),
			spyOn(databaseFactory, "runWrite").mockImplementation((write) => factory.runWrite(write)),
		);
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory.shutdown();
		removeTreeSync(tempDir);
	});

	test("keeps the first position for a title repeated past the first 100 entries", async () => {
		await seedManualOrderTitles(factory, 102);

		await collectionRepository.updateManualOrder({
			collectionId: MANUAL_ORDER_COLLECTION_ID,
			metadataIds: [...manualInOrder(101), "manual-0"],
		});

		const orders = await readManualOrderSortOrders(factory);
		expect(orders["manual-0"]).toBe(0);
		expect(orders["manual-100"]).toBe(100);
		expect(orders["manual-101"]).toBe(900101);
	});

	test("lets a title repeated in a later 2000-title block overwrite its earlier position", async () => {
		await seedManualOrderTitles(factory, 2000);

		await collectionRepository.updateManualOrder({
			collectionId: MANUAL_ORDER_COLLECTION_ID,
			metadataIds: [...manualInOrder(2000), "manual-0"],
		});

		const orders = await readManualOrderSortOrders(factory);
		expect(orders["manual-0"]).toBe(2000);
		expect(orders["manual-1"]).toBe(1);
		expect(orders["manual-1999"]).toBe(1999);
	});

	test("applies a 101-title order committed by the caller's transaction", async () => {
		await seedManualOrderTitles(factory, 101);

		await factory.transaction(async (tx) => {
			await collectionRepository.updateManualOrder({ collectionId: MANUAL_ORDER_COLLECTION_ID, metadataIds: manualReversedOrder(101), tx });
		});

		const orders = await readManualOrderSortOrders(factory);
		expect(orders["manual-0"]).toBe(100);
		expect(orders["manual-99"]).toBe(1);
		expect(orders["manual-100"]).toBe(0);
	});

	test("rolls back a 101-title order when the caller's transaction fails", async () => {
		await seedManualOrderTitles(factory, 101);
		const boom = new Error("boom");

		await expect(
			factory.transaction(async (tx) => {
				await collectionRepository.updateManualOrder({
					collectionId: MANUAL_ORDER_COLLECTION_ID,
					metadataIds: manualReversedOrder(101),
					tx,
				});
				throw boom;
			}),
		).rejects.toBe(boom);

		const orders = await readManualOrderSortOrders(factory);
		expect(orders["manual-0"]).toBe(900000);
		expect(orders["manual-100"]).toBe(900100);
	});
});
