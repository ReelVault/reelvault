import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTree } from "@/utils/filesystem/directory.utils";

import { sweepAbandonedPluginPackageDirectories } from "./plugin-package-temp.utils";

const temporaryRoots: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryRoots.splice(0).map(async (root) => await removeTree(root)));
});

describe("sweepAbandonedPluginPackageDirectories", () => {
	test("removes day-old package staging directories and leaves fresh staging, unrelated directories and files in place", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-plugin-packages-"));
		temporaryRoots.push(root);
		const abandoned = join(root, "reelvault-plugin-extract-Abandoned1");
		const fresh = join(root, "reelvault-plugin-pkg-Fresh2");
		const unrelated = join(root, "unrelated-staging");
		const stagingFile = join(root, "reelvault-plugin-archive-NotADirectory");
		await mkdir(abandoned, { recursive: true });
		await writeFile(join(abandoned, "index.mjs"), "abandoned package copy");
		await mkdir(fresh, { recursive: true });
		await writeFile(join(fresh, "package.zip"), "live download");
		await mkdir(unrelated, { recursive: true });
		await writeFile(join(unrelated, "keep.txt"), "not plugin staging");
		await writeFile(stagingFile, "a file, not a staging directory");

		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await utimes(abandoned, twoDaysAgo, twoDaysAgo);
		await utimes(unrelated, twoDaysAgo, twoDaysAgo);
		await utimes(stagingFile, twoDaysAgo, twoDaysAgo);

		await sweepAbandonedPluginPackageDirectories(root);

		expect(existsSync(abandoned)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
		expect(existsSync(join(unrelated, "keep.txt"))).toBe(true);
		expect(existsSync(stagingFile)).toBe(true);
	});

	test("leaves a missing staging root missing", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-plugin-packages-"));
		temporaryRoots.push(root);
		const missing = join(root, "missing");

		await sweepAbandonedPluginPackageDirectories(missing);

		expect(existsSync(missing)).toBe(false);
	});
});
