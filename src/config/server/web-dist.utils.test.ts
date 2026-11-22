import { afterEach, expect, test } from "bun:test";
import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@/config/env.config";
import { removeTree } from "@/utils/directory.utils";
import { resolveWebVersion } from "./web-dist.utils";

const originalWebDist = env.APP_WEB_DIST;
const temporaryDirectories: string[] = [];

afterEach(async () => {
	env.APP_WEB_DIST = originalWebDist;
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

test("reports the new web version after version.json is replaced with a different mtime", async () => {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-web-dist-"));
	temporaryDirectories.push(directory);
	env.APP_WEB_DIST = directory;
	const versionFile = join(directory, "version.json");
	await writeFile(versionFile, JSON.stringify({ version: "1.0.0" }));
	const firstDate = new Date("2026-01-01T00:00:00.000Z");
	await utimes(versionFile, firstDate, firstDate);

	expect(resolveWebVersion()).toBe("1.0.0");

	await writeFile(versionFile, JSON.stringify({ version: "2.0.0" }));
	const secondDate = new Date("2026-02-01T00:00:00.000Z");
	await utimes(versionFile, secondDate, secondDate);

	expect(resolveWebVersion()).toBe("2.0.0");
});
