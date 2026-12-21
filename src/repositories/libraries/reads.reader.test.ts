import { describe, expect, test } from "bun:test";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { librariesRepository } from "./libraries.repository";

const db = useTestDatabase({ queryStats: true });

async function activePaths(): Promise<string[]> {
	return (await librariesRepository.findActiveLibraryPathsCached()).map((entry) => entry.path);
}

describe("findActiveLibraryPathsCached cache", () => {
	test("a repeated read serves the cached list without a query", async () => {
		await librariesRepository.create({ values: { name: "Movies", type: "movies", paths: [{ path: "/media/a" }] } });
		expect(await activePaths()).toEqual(["/media/a"]);

		db.resetStatements();
		expect(await activePaths()).toEqual(["/media/a"]);
		expect(db.statements()).toBe(0);
	});

	test("a path edit replaces the cached active paths", async () => {
		const library = await librariesRepository.create({ values: { name: "Movies", type: "movies", paths: [{ path: "/media/a" }] } });
		if (!library) throw new Error("Expected the library to be created");
		expect(await activePaths()).toEqual(["/media/a"]);

		await librariesRepository.update({ primaryId: library.id, values: { paths: [{ path: "/media/b" }] } });

		expect(await activePaths()).toEqual(["/media/b"]);
	});

	test("deleting a library drops its paths from the cached list", async () => {
		const library = await librariesRepository.create({ values: { name: "Shows", type: "tv_shows", paths: [{ path: "/media/shows" }] } });
		if (!library) throw new Error("Expected the library to be created");
		expect(await activePaths()).toEqual(["/media/shows"]);

		await librariesRepository.deleteWithDependents(library.id);

		expect(await activePaths()).toEqual([]);
	});
});
