import { afterAll, describe, expect, test } from "bun:test";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { FileScannerService } from "./file.scanner";

// The scanner resolves path policies from the database; give it a migrated DB.
useTestDatabase();

// The per-path timeout is the only thing that can end a scan whose filesystem call never settles.
mockModuleWithRealExports("@/utils/filesystem/directory.utils", {
	scanFilesWithStats: () =>
		new Promise<never>(() => {
			// Never settles: the per-path timeout is the only thing that can end the scan.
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
});
