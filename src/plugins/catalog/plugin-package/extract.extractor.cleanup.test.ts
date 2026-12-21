import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { Logger, LogMeta } from "@reelvault/sdk/common";
import { strToU8, zipSync } from "fflate";

import { noopLogger } from "../../../../tests/helpers/logger.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";

interface WarningRecord {
	message: string;
	meta: LogMeta | undefined;
}

const warnings: WarningRecord[] = [];
const capturingLogger: Logger = {
	...noopLogger(),
	warn: (message, meta) => {
		warnings.push({ message, meta });
	},
};
mockModuleWithRealExports("@/utils/logging/logger.utils", { createLogger: () => capturingLogger });

let cleanupFailure: Error | undefined;
mockModuleWithRealExports("@/utils/filesystem/directory.utils", {
	removeTree: () => (cleanupFailure ? Promise.reject(cleanupFailure) : Promise.resolve()),
});

// Imported after the mocks so the extractor's module-level logger and removeTree are the controlled ones.
const { extractPluginPackage, withExtractedArchive, withExtractedPackageFile } = await import("./extract.extractor");

const scratch = useTempDir("reelvault-extract-cleanup-");
const packageArchive = new Uint8Array(zipSync({ "org.example.cleanup/plugin.json": strToU8("{}") }));

afterEach(() => {
	warnings.length = 0;
	cleanupFailure = undefined;
});

afterAll(() => {
	restoreModuleMocks();
});

async function writeArchive(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const path = join(scratch(), "package.bin");
	await Bun.write(path, bytes);

	return path;
}

describe("plugin package extraction cleanup", () => {
	test("keeps the work error when the extraction cleanup also fails", async () => {
		cleanupFailure = new Error("extraction cleanup failed");
		const workError = new Error("install failed");

		await expect(withExtractedPackageFile(await writeArchive(packageArchive), () => Promise.reject(workError))).rejects.toBe(workError);
		expect(warnings.map(({ message }) => message)).toEqual(["Failed to remove a plugin package staging directory"]);
		expect(warnings[0]?.meta?.error).toBe(cleanupFailure);
	});

	test("still reports a cleanup failure when the work succeeded", async () => {
		cleanupFailure = new Error("extraction cleanup failed");

		await expect(withExtractedPackageFile(await writeArchive(packageArchive), () => Promise.resolve("installed"))).rejects.toBe(
			cleanupFailure,
		);
		expect(warnings).toEqual([]);
	});

	test("returns the work result when the cleanup succeeds", async () => {
		await expect(withExtractedPackageFile(await writeArchive(packageArchive), () => Promise.resolve("installed"))).resolves.toBe(
			"installed",
		);
		expect(warnings).toEqual([]);
	});

	test("keeps the run error when the archive staging cleanup also fails", async () => {
		cleanupFailure = new Error("archive cleanup failed");
		const runError = new Error("validation failed");

		await expect(withExtractedArchive(new Blob([packageArchive]), { tempPrefix: "cleanup" }, () => Promise.reject(runError))).rejects.toBe(
			runError,
		);
		expect(warnings.map(({ message }) => message)).toEqual([
			"Failed to remove a plugin package staging directory",
			"Failed to remove a plugin package staging directory",
		]);
		for (const warning of warnings) expect(warning.meta?.error).toBe(cleanupFailure);
	});

	test("keeps the extraction error when the staging cleanup also fails", async () => {
		cleanupFailure = new Error("staging cleanup failed");
		const rarMagic = Uint8Array.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);

		await expect(extractPluginPackage(await writeArchive(rarMagic))).rejects.toMatchObject({ code: "plugin.archive_format_unsupported" });
		expect(warnings.map(({ message }) => message)).toEqual(["Failed to remove a plugin package staging directory"]);
		expect(warnings[0]?.meta?.error).toBe(cleanupFailure);
	});
});
