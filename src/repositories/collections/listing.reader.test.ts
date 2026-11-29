import { describe, expect, test } from "bun:test";
import { asc, like } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildPageResponse } from "@/integrations/drizzle-orm/query/pagination.utils";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { countQualifyingCollections, findQualifyingCollectionPage, findQualifyingCollectionRows } from "./listing.reader";

const db = useTestDatabase();

async function seedCollections(prefix: string, count: number): Promise<void> {
	for (let index = 0; index < count; index++) {
		const id = `${prefix}-${index}`;
		await db.client().insert(schema.collections).values({ id, stableKey: id, name: id });
		const [title] = await db
			.client()
			.insert(schema.metadata)
			.values({ stableKey: `${id}-title`, title: `${id} title`, type: "movie", releaseDate: "2001-01-01", overview: "Overview" })
			.returning({ id: schema.metadata.id });
		if (!title) throw new Error("metadata insert returned no row");
		await db.client().insert(schema.metadataCollections).values({ metadataId: title.id, collectionId: id, sortOrder: 0 });
	}
}

describe("qualifying collection page", () => {
	test("returns page one with the same rows and total as the two-query path", async () => {
		const prefix = `page-one-${crypto.randomUUID()}`;
		await seedCollections(prefix, 3);
		const where = like(schema.collections.name, `${prefix}%`);
		const scope = { where, minItems: 1, orderBy: asc(schema.collections.name), limit: 2, offset: 0 };

		const page = await findQualifyingCollectionPage(scope);
		const previousRows = await findQualifyingCollectionRows(scope);
		const previousTotal = await countQualifyingCollections({ where, minItems: 1 });

		expect(page.rows.map((row) => row.id)).toEqual(previousRows.map((row) => row.id));
		expect(page.total).toBe(previousTotal);
		expect(page.total).toBe(3);
		const response = buildPageResponse({ total: page.total, pagination: { page: 1, limit: 2, offset: 0 }, data: page.rows });
		expect(response).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2, hasMore: true });
		expect(response.data.map((row) => row.id)).toEqual([`${prefix}-0`, `${prefix}-1`]);
	});

	test("returns page two with the same rows and total as the two-query path", async () => {
		const prefix = `page-two-${crypto.randomUUID()}`;
		await seedCollections(prefix, 3);
		const where = like(schema.collections.name, `${prefix}%`);
		const scope = { where, minItems: 1, orderBy: asc(schema.collections.name), limit: 2, offset: 2 };

		const page = await findQualifyingCollectionPage(scope);
		const previousRows = await findQualifyingCollectionRows(scope);
		const previousTotal = await countQualifyingCollections({ where, minItems: 1 });

		expect(page.rows.map((row) => row.id)).toEqual(previousRows.map((row) => row.id));
		expect(page.total).toBe(previousTotal);
		expect(page.total).toBe(3);
		const response = buildPageResponse({ total: page.total, pagination: { page: 2, limit: 2, offset: 2 }, data: page.rows });
		expect(response).toMatchObject({ page: 2, limit: 2, total: 3, totalPages: 2, hasMore: false });
		expect(response.data.map((row) => row.id)).toEqual([`${prefix}-2`]);
	});

	test("keeps the total when the requested page is past the last row", async () => {
		const prefix = `past-end-${crypto.randomUUID()}`;
		await seedCollections(prefix, 3);
		const where = like(schema.collections.name, `${prefix}%`);
		const scope = { where, minItems: 1, orderBy: asc(schema.collections.name), limit: 2, offset: 6 };

		const page = await findQualifyingCollectionPage(scope);
		const previousTotal = await countQualifyingCollections({ where, minItems: 1 });

		expect(page.rows).toEqual([]);
		expect(page.total).toBe(previousTotal);
		expect(page.total).toBe(3);
	});

	test("reports an empty result as zero without a fallback count", async () => {
		const prefix = `empty-${crypto.randomUUID()}`;
		const where = like(schema.collections.name, `${prefix}%`);
		const scope = { where, minItems: 1, orderBy: asc(schema.collections.name), limit: 2, offset: 0 };

		const page = await findQualifyingCollectionPage(scope);

		expect(page.rows).toEqual([]);
		expect(page.total).toBe(0);
		const response = buildPageResponse({ total: page.total, pagination: { page: 1, limit: 2, offset: 0 }, data: page.rows });
		expect(response).toMatchObject({ page: 1, limit: 2, total: 0, totalPages: 0, hasMore: false });
	});
});
