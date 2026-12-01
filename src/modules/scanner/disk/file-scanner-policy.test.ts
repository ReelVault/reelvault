import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { FileScannerService } from "./file.scanner";

const tempDir = useTempDir("reelvault-scanner-policy-");
let policyDepth = 10;
let policyPatterns: string[] = [];

mockModuleWithRealExports("@/services/policies/library-policy.service", {
	resolveScanMaxDepth: () => Promise.resolve(policyDepth),
	resolveScanIgnorePatterns: () => Promise.resolve(policyPatterns),
});

const extensions = [".mkv"];

beforeEach(() => {
	policyDepth = 10;
	policyPatterns = [];
	const root = tempDir();
	mkdirSync(join(root, "nested"));
	writeFileSync(join(root, "movie.mkv"), "x");
	writeFileSync(join(root, "sample.mkv"), "x");
	writeFileSync(join(root, "nested", "episode.mkv"), "x");
});

afterAll(() => {
	restoreModuleMocks();
});

async function scan(root: string): Promise<string[]> {
	return await new FileScannerService().scan({ paths: [root], extensions });
}

describe("file scanner path policies", () => {
	test("uses the resolved depth for a library root", async () => {
		policyDepth = 1;

		const files = await scan(tempDir());

		expect(files).toEqual([join(tempDir(), "movie.mkv")]);
	});

	test("applies configured ignore patterns from the path policy", async () => {
		policyPatterns = ["movie.mkv"];

		const files = await scan(tempDir());

		expect(files).toEqual([join(tempDir(), "nested", "episode.mkv")]);
	});

	test("keeps sample.* excluded while defaults are active", async () => {
		const files = await scan(tempDir());

		expect(files.toSorted()).toEqual([join(tempDir(), "movie.mkv"), join(tempDir(), "nested", "episode.mkv")]);
	});

	test("!defaults opts out of the fixed sample rule", async () => {
		policyPatterns = ["!defaults"];

		const files = await scan(tempDir());

		expect(files.toSorted()).toEqual([
			join(tempDir(), "movie.mkv"),
			join(tempDir(), "nested", "episode.mkv"),
			join(tempDir(), "sample.mkv"),
		]);
	});

	test("an explicit depth overrides the path policy depth", async () => {
		policyDepth = 3;

		const files = await new FileScannerService().scan({ paths: [tempDir()], extensions, maxDepth: 1 });

		expect(files).toEqual([join(tempDir(), "movie.mkv")]);
	});
});
