import { expect, test } from "bun:test";

import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";

import { insertLibraries, selectLibraries } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { toLibraryWithRelations } from "./relations.utils";

const db = useTestDatabase();

const emptyRelations = { paths: new Map(), mediaFiles: new Map(), stats: new Map() };

async function seedLibrary() {
	await insertLibraries(db.client(), { id: "lib-1", name: "Movies", type: "movies", recognitionStrategy: null });
	const [library] = await selectLibraries(db.client());
	if (!library) throw new Error("Expected the seeded library row");
	return library;
}

test("a read naming no relations answers the named fields plus the internal configuration columns", async () => {
	const library = await seedLibrary();

	const result = toLibraryWithRelations(library, emptyRelations, parseFields({ fields: "id,name" }));

	expect(Object.keys(result).toSorted().join(",")).toBe(
		"artworkPolicy,downloadsPolicy,id,metadataLanguage,metadataRefreshPolicy,metadataStorageMode,name,nfoCaseInsensitive,nfoLookupDepth,recognitionStrategy,scanIgnorePatterns,scanMaxDepth,sidecarFlavor,subtitleStorageMode,trickplayAutoOnRefresh,trickplayStorageMode",
	);
	expect(result.id).toBe("lib-1");
	expect(result.name).toBe("Movies");
});

test("a read naming the media count answers the stored aggregate", async () => {
	const library = await seedLibrary();
	const relations = {
		paths: new Map(),
		mediaFiles: new Map(),
		stats: new Map([["lib-1", { totalMediaFiles: 7, totalSize: 12345 }]]),
	};

	const result = toLibraryWithRelations(library, relations, parseFields({ fields: "id,totalMediaFiles" }));

	expect(Object.keys(result).toSorted().join(",")).toBe(
		"artworkPolicy,downloadsPolicy,id,metadataLanguage,metadataRefreshPolicy,metadataStorageMode,nfoCaseInsensitive,nfoLookupDepth,recognitionStrategy,scanIgnorePatterns,scanMaxDepth,sidecarFlavor,subtitleStorageMode,totalMediaFiles,trickplayAutoOnRefresh,trickplayStorageMode",
	);
	expect(result.totalMediaFiles).toBe(7);
});
