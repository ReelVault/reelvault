import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { PromiseTimeoutError } from "@/utils/async/promise.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { describePath, resolveConfinedLibraryFilePath } from "./libraries.utils";

const db = useTestDatabase();

describe("describePath", () => {
	test("reports an existing directory as existing and a directory", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rv-describe-path-"));
		try {
			expect(await describePath(dir)).toEqual({ exists: true, isDirectory: true });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("reports a path whose stat times out as missing instead of waiting on it", async () => {
		mockModuleWithRealExports("@/utils/filesystem/file.utils", {
			statWithTimeout: () => Promise.reject(new PromiseTimeoutError("stat timed out")),
		});
		try {
			expect(await describePath(tmpdir())).toEqual({ exists: false, isDirectory: false });
		} finally {
			restoreModuleMocks();
		}
	});
});

describe("resolveConfinedLibraryFilePath", () => {
	test("returns the real path for a file inside an active library and refuses a link that escapes it", async () => {
		const root = mkdtempSync(join(tmpdir(), "rv-confined-root-"));
		const outside = mkdtempSync(join(tmpdir(), "rv-confined-outside-"));
		try {
			writeFileSync(join(root, "movie.mkv"), "video");
			writeFileSync(join(outside, "secret.mkv"), "secret");
			symlinkSync(join(outside, "secret.mkv"), join(root, "link.mkv"));
			const client = db.client();
			const [library] = await client
				.insert(schema.libraries)
				.values({ name: "Confined", type: "movies" })
				.returning({ id: schema.libraries.id });
			if (!library) throw new Error("Expected a library row");
			await client.insert(schema.libraryPaths).values({ libraryId: library.id, stableKey: "confined-root", path: root });

			expect(await resolveConfinedLibraryFilePath(join(root, "movie.mkv"))).toBe(join(realpathSync(root), "movie.mkv"));
			expect(await resolveConfinedLibraryFilePath(join(root, "link.mkv"))).toBeUndefined();
			expect(await resolveConfinedLibraryFilePath(join(outside, "secret.mkv"))).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});
});
