import { afterEach, expect, test } from "bun:test";
import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { env } from "@/config/env.config";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { resolveWebApiContractVersion, resolveWebDistRoot, resolveWebVersion } from "./web-dist.utils";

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

async function serveVersionFile(payload: Record<string, unknown>): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-web-contract-"));
	temporaryDirectories.push(directory);
	env.APP_WEB_DIST = directory;
	await writeFile(join(directory, "version.json"), JSON.stringify(payload));
}

test("reports the API contract the build declares, which can differ from its release version", async () => {
	await serveVersionFile({ version: "1.5.1", apiContractVersion: "1.5.0" });

	expect(resolveWebApiContractVersion()).toBe("1.5.0");
});

test("reports the contract of the release line for a build that predates the declared contract", async () => {
	await serveVersionFile({ version: "1.5.1" });

	expect(resolveWebApiContractVersion()).toBe("1.5.0");
});

test("reports no contract for a build whose release version is not a plain semantic version", async () => {
	await serveVersionFile({ version: "dev-build" });

	expect(resolveWebApiContractVersion()).toBeNull();
});

test("ignores a declared contract that is not a plain semantic version", async () => {
	await serveVersionFile({ version: "1.4.0", apiContractVersion: "contract-two" });

	expect(resolveWebApiContractVersion()).toBe("1.4.0");
});

test("resolves each swapped APP_WEB_DIST value on its own", async () => {
	const first = await mkdtemp(join(tmpdir(), "reelvault-web-dist-first-"));
	const second = await mkdtemp(join(tmpdir(), "reelvault-web-dist-second-"));
	temporaryDirectories.push(first, second);

	env.APP_WEB_DIST = first;
	expect(resolveWebDistRoot()).toBe(first);
	expect(resolveWebDistRoot()).toBe(first);

	env.APP_WEB_DIST = second;
	expect(resolveWebDistRoot()).toBe(second);

	env.APP_WEB_DIST = join(tmpdir(), `reelvault-missing-web-dist-${crypto.randomUUID()}`);
	expect(resolveWebDistRoot()).toBeNull();

	env.APP_WEB_DIST = first;
	expect(resolveWebDistRoot()).toBe(first);
});

test("reports no contract when no web UI is served", () => {
	env.APP_WEB_DIST = join(tmpdir(), `reelvault-missing-web-dist-${crypto.randomUUID()}`);

	expect(resolveWebApiContractVersion()).toBeNull();
});
