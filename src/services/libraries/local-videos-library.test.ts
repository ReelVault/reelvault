import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { libraryWatcherService } from "@/services/libraries/watching/library-watcher.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { selectLibraries } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { createLibrary, updateLibrary } from "./crud.service";

const db = useTestDatabase();
const stubs: MethodStub[] = [];
const tempDirs: string[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const dir of tempDirs.splice(0)) removeTreeSync(dir);
});

test("a local videos library can be created and renamed through the library service", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-local-library-"));
	tempDirs.push(root);
	stubs.push(stubMethod(libraryWatcherService, "syncWatchers", () => Promise.resolve()));

	const created = await createLibrary({ name: "Home videos", type: "local_videos", paths: [{ path: root }] });
	const updated = await updateLibrary(created.id, { name: "Personal videos" });

	expect(updated.type).toBe("local_videos");
	expect(await selectLibraries(db.client())).toMatchObject([{ name: "Personal videos", type: "local_videos" }]);
});
