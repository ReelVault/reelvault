import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTreeSync } from "@/utils/directory.utils";
import { collectionRepository } from "./collections.repository";

describe("collectionRepository page hasMore", () => {
	let tempDir: string;
	let factory: DatabaseFactory;
	const spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-collections-has-more-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"));
		factory.migrate();
		spies.push(spyOn(databaseFactory, "getClient").mockImplementation((options) => factory.getClient(options)));
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory.shutdown();
		removeTreeSync(tempDir);
	});

	async function seedCollections(prefix: string, count: number) {
		const db = factory.getClient();
		for (let index = 0; index < count; index++) {
			const name = `${prefix}-${index}`;
			await db.insert(schema.collections).values({ id: name, stableKey: name, name });
			const [title] = await db
				.insert(schema.metadata)
				.values({ stableKey: `${name}-title`, title: `${name} title`, type: "movie", releaseDate: "2001-01-01", overview: "Overview" })
				.returning({ id: schema.metadata.id });
			if (!title) throw new Error("metadata insert returned no row");
			await db.insert(schema.metadataCollections).values({ metadataId: title.id, collectionId: name, sortOrder: 0 });
		}
	}

	test("reports a successor while another collection follows the page", async () => {
		const prefix = `successor-${crypto.randomUUID()}`;
		await seedCollections(prefix, 3);

		const page = await collectionRepository.findPage({ name: prefix, minItems: 1, limit: 2 });

		expect(page.total).toBe(3);
		expect(page.data).toHaveLength(2);
		expect(page.hasMore).toBe(true);
	});

	test("reports no successor on the final page", async () => {
		const prefix = `last-page-${crypto.randomUUID()}`;
		await seedCollections(prefix, 3);

		const page = await collectionRepository.findPage({ name: prefix, minItems: 1, limit: 2, page: 2 });

		expect(page.total).toBe(3);
		expect(page.data).toHaveLength(1);
		expect(page.hasMore).toBe(false);
	});
});
