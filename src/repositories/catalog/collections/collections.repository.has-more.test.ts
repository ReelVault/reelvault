import { describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { collectionRepository } from "./collections.repository";

const db = useTestDatabase();

describe("collectionRepository page hasMore", () => {
	async function seedCollections(prefix: string, count: number) {
		const client = db.client();
		for (let index = 0; index < count; index++) {
			const name = `${prefix}-${index}`;
			await client.insert(schema.collections).values({ id: name, stableKey: name, name });
			const [title] = await client
				.insert(schema.metadata)
				.values({ stableKey: `${name}-title`, title: `${name} title`, type: "movie", releaseDate: "2001-01-01", overview: "Overview" })
				.returning({ id: schema.metadata.id });
			if (!title) throw new Error("metadata insert returned no row");
			await client.insert(schema.metadataCollections).values({ metadataId: title.id, collectionId: name, sortOrder: 0 });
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
