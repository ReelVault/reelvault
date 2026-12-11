import { describe, expect, test } from "bun:test";
import { toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { insertCollections } from "../../../tests/helpers/rows.fixture";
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
		const context = toResourceActionContext({ role: "admin" }, null, { trickplay: false, downloads: true });

		const collection = await collectionsService.getById("c-1", undefined, context);

		expect(collection.actions).toEqual({ manage: { allowed: true } });
		expect(collection.name).toBe("Saga");
		expect(collection.stableKey).toBe("collection:saga");
	});
});
