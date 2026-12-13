import { afterAll, describe, expect, test } from "bun:test";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { FileScannerService } from "./file.scanner";

// The scanner resolves path policies from the database; give it a migrated DB.
useTestDatabase();

const DEAD_ROOT = "/media/library";

// The per-path timeout is the only thing that can end a scan whose filesystem call never settles.
mockModuleWithRealExports("@/utils/filesystem/directory.utils", {
	scanFilesWithStatsDetailed: (path: string) =>
		path === DEAD_ROOT
			? new Promise<never>(() => {
					// Never settles: the per-path timeout is the only thing that can end the scan.
				})
			: Promise.resolve({
					entries: [{ filePath: `${path}/movie.mkv`, size: 3, mtimeMs: 1_700_000_000_000 }],
					incomplete: false,
					walkFailed: false,
				}),
});

afterAll(() => {
	restoreModuleMocks();
});

describe("FileScannerService path timeout", () => {
	test("skips a path whose scan exceeds the deadline instead of hanging", async () => {
		const scanner = new FileScannerService(20);

		const entries = await scanner.scanWithStats({ paths: ["/media/library"], extensions: [".mkv"] });

		expect(entries).toEqual([]);
	});

	test("admits another root's files when one root times out", async () => {
		const scanner = new FileScannerService(20);

		const entries = await scanner.scanWithStats({ paths: [DEAD_ROOT, "/media/good"], extensions: [".mkv"] });

		expect(entries).toEqual([{ filePath: "/media/good/movie.mkv", size: 3, mtimeMs: 1_700_000_000_000 }]);
	});

	test("reports a timed-out root as incomplete instead of empty", async () => {
		const scanner = new FileScannerService(20);

		const result = await scanner.scanWithStatsDetailed({ paths: [DEAD_ROOT, "/media/good"], extensions: [".mkv"] });

		expect(result.incompleteRoots).toEqual([DEAD_ROOT]);
		expect([...result.entries.values()]).toEqual([{ filePath: "/media/good/movie.mkv", size: 3, mtimeMs: 1_700_000_000_000 }]);
	});
});
