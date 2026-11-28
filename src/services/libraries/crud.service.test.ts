import { describe, expect, test } from "bun:test";
import { toResourceActionContext } from "@/services/auth/resource-actions.service";
import { resolveLibraryLanguage } from "@/services/catalog/metadata/providers/library-metadata-language.resolver";
import { insertLibraries } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { deleteLibrary, getLibraryById } from "./crud.service";

const db = useTestDatabase();

describe("deleteLibrary", () => {
	test("drops the deleted library's metadata-language override from the cache", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Polish", type: "movies", metadataLanguage: "pl" });
		if (!library) throw new Error("Expected the library insert to return a row");
		expect(await resolveLibraryLanguage(library.id)).toBe("pl");

		await deleteLibrary(library.id);

		expect(await resolveLibraryLanguage(library.id)).toBeUndefined();
	});
});

describe("getLibraryById", () => {
	test("attaches manage to the detail read without dropping the library fields", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Polish", type: "movies", metadataLanguage: "pl" });
		if (!library) throw new Error("Expected the library insert to return a row");
		const context = toResourceActionContext({ role: "admin" }, null, { trickplay: false, downloads: true });

		const detail = await getLibraryById(library.id, undefined, undefined, context);

		expect(detail.actions).toEqual({ manage: { allowed: true } });
		expect(detail.name).toBe("Polish");
		expect(detail.metadataLanguage).toBe("pl");
	});

	test("refuses library management to a regular user", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Movies", type: "movies" });
		if (!library) throw new Error("Expected the library insert to return a row");
		const context = toResourceActionContext({ role: "user" }, null, { trickplay: false, downloads: true });

		const detail = await getLibraryById(library.id, undefined, undefined, context);

		expect(detail.actions).toEqual({ manage: { allowed: false, reason: "permission.denied" } });
		expect(detail.name).toBe("Movies");
	});
});
