import { describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";

import { insertCollections, insertMetadata, insertProviders } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { collectionsService } from "./collections.service";

const db = useTestDatabase();

describe("collectionsService.create", () => {
	test("stores a collection name without the surrounding spaces", async () => {
		const created = await collectionsService.create({ name: "  Favorites  " });

		expect(created.name).toBe("Favorites");
	});

	test("refuses a blank collection name with its validation code", async () => {
		await expect(collectionsService.create({ name: "   " })).rejects.toMatchObject({
			category: "validation",
			code: "collections.name_required",
		});
	});

	test("attaches manage to the detail read without dropping the collection fields", async () => {
		await insertCollections(db.client(), { id: "c-1", stableKey: "collection:saga", name: "Saga" });
		const context = toResourceActionContext({ role: "admin" }, null, { trickplay: false, downloads: true, cast: false, discovery: false });

		const collection = await collectionsService.getById("c-1", undefined, context);

		expect(collection.actions).toEqual({ manage: { allowed: true } });
		expect(collection.name).toBe("Saga");
		expect(collection.stableKey).toBe("collection:saga");
	});
});

describe("collectionsService detail actions", () => {
	test("a route include set keeps the action block only when it names actions", async () => {
		await insertCollections(db.client(), { id: "c-include", stableKey: "collection:include", name: "Include" });
		const context = toResourceActionContext({ role: "admin" }, null, { trickplay: false, downloads: true, cast: false, discovery: false });

		const kept = await collectionsService.getById("c-include", undefined, context, new Set(["actions"]));
		const pruned = await collectionsService.getById("c-include", undefined, context, new Set(["images"]));

		expect(kept.actions).toEqual({ manage: { allowed: true } });
		expect(pruned.actions).toBeUndefined();
	});
});

describe("collectionsService detail relations and images", () => {
	async function seedImageShelf() {
		await insertCollections(db.client(), { id: "c-images", stableKey: "collection:images", name: "Images Shelf" });
		await insertProviders(db.client(), {
			id: "provider-1",
			stableKey: "provider-1",
			name: "Provider One",
			entityType: "collection",
			externalId: "ext-1",
		});
		await db.client().insert(schema.collectionProviders).values({ collectionId: "c-images", providerId: "provider-1" });
		await insertMetadata(db.client(), [
			{ id: "title-1", stableKey: "title-1", title: "Film", type: "movie", releaseDate: "2026-01-01" },
			{ id: "title-2", stableKey: "title-2", title: "Second", type: "movie", releaseDate: "2026-02-01" },
		]);
		await db
			.client()
			.insert(schema.metadataCollections)
			.values([
				{ metadataId: "title-1", collectionId: "c-images", sortOrder: 0 },
				{ metadataId: "title-2", collectionId: "c-images", sortOrder: 1 },
			]);
		await db
			.client()
			.insert(schema.images)
			.values([
				{ id: "img-a", stableKey: "img-a", localPath: "/img/a.jpg", contentType: "image/jpeg" },
				{ id: "img-orphan", stableKey: "img-orphan", localPath: "/img/orphan.jpg", contentType: "image/jpeg" },
			]);
		await db.client().insert(schema.metadataImages).values({ metadataId: "title-1", imageId: "img-a", imageType: "poster" });
	}

	test("an internal detail read keeps providers, count and posters", async () => {
		await seedImageShelf();

		const collection = await collectionsService.getById("c-images");

		expect(collection.metadataCount).toBe(2);
		expect(collection.providers.map((provider) => provider.name)).toEqual(["Provider One"]);
		expect(collection.posterImages.map((poster) => poster.imageId)).toEqual(["img-a"]);
	});

	test("a route detail read without images suppresses providers, count and posters", async () => {
		await seedImageShelf();

		const collection = await collectionsService.getById("c-images", undefined, undefined, new Set());

		expect(collection.name).toBe("Images Shelf");
		expect(collection.providers).toEqual([]);
		expect(collection.metadataCount).toBe(0);
		expect(collection.posterImages).toEqual([]);
	});

	test("a route detail read with images keeps only the posters", async () => {
		await seedImageShelf();

		const collection = await collectionsService.getById("c-images", undefined, undefined, new Set(["images"]));

		expect(collection.posterImages.map((poster) => poster.imageId)).toEqual(["img-a"]);
		expect(collection.providers).toEqual([]);
		expect(collection.metadataCount).toBe(0);
	});

	test("images passed in by the caller are read without the member preview", async () => {
		await seedImageShelf();

		const images = await collectionsService.getImages("c-images", [{ imageId: "img-orphan" }, { imageId: "img-missing" }]);

		expect(images).toHaveLength(2);
		expect(images[0]?.imageType).toBe("poster");
		expect(images[0]?.data?.id).toBe("img-orphan");
		expect(images[1]?.data).toBeNull();
	});

	test("images without passed-in posters fall back to the member previews", async () => {
		await seedImageShelf();

		const images = await collectionsService.getImages("c-images");

		expect(images).toHaveLength(1);
		expect(images[0]?.imageType).toBe("poster");
		expect(images[0]?.data?.id).toBe("img-a");
	});

	test("images refuse a missing collection with the not-found code", async () => {
		await expect(collectionsService.getImages("missing")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
		});
	});
});
