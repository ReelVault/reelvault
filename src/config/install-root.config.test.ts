import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { INSTALL_ROOT_ENV_KEY, isCompiledExecutable, resolveInstallRoot } from "./install-root.config";

const roots: string[] = [];

afterAll(() => {
	for (const root of roots.splice(0)) removeTreeSync(root);
});

function createRoot(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	roots.push(root);

	return root;
}

function writeServerManifest(directory: string): void {
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "reelvault-server", version: "1.0.0" }));
}

describe("resolveInstallRoot", () => {
	test("resolves a checkout to the directory holding the server manifest", () => {
		const checkout = createRoot("reelvault-checkout-");
		writeServerManifest(checkout);
		const moduleDirectory = join(checkout, "src", "config");
		mkdirSync(moduleDirectory, { recursive: true });

		expect(resolveInstallRoot({ moduleDirectory, cwd: tmpdir(), env: {} })).toBe(checkout);
	});

	test("resolves a release layout to the root above the server tree", () => {
		const release = createRoot("reelvault-release-");
		writeServerManifest(join(release, "server"));
		mkdirSync(join(release, "bun"), { recursive: true });
		const moduleDirectory = join(release, "server", "src", "config");
		mkdirSync(moduleDirectory, { recursive: true });

		expect(resolveInstallRoot({ moduleDirectory, cwd: tmpdir(), env: {} })).toBe(release);
	});

	test("falls back to the working directory when a compiled executable has no explicit root", () => {
		expect(resolveInstallRoot({ moduleDirectory: "/$bunfs/root", cwd: "/opt/reelvault", env: {} })).toBe("/opt/reelvault");
	});

	test("takes the explicit installation root in a compiled executable", () => {
		const env = { [INSTALL_ROOT_ENV_KEY]: "/srv/reelvault" };

		expect(resolveInstallRoot({ moduleDirectory: "/$bunfs/root", cwd: "/opt/reelvault", env })).toBe("/srv/reelvault");
	});

	test("resolves a relative explicit root against the working directory", () => {
		const env = { [INSTALL_ROOT_ENV_KEY]: ".." };

		expect(resolveInstallRoot({ moduleDirectory: "/$bunfs/root", cwd: "/opt/reelvault/server", env })).toBe("/opt/reelvault");
	});

	test("keeps the explicit root authoritative in a source run too", () => {
		const checkout = createRoot("reelvault-explicit-");
		writeServerManifest(checkout);
		const env = { [INSTALL_ROOT_ENV_KEY]: "/srv/reelvault" };

		expect(resolveInstallRoot({ moduleDirectory: join(checkout, "src"), cwd: tmpdir(), env })).toBe("/srv/reelvault");
	});
});

describe("isCompiledExecutable", () => {
	test.each([
		{ directory: "/$bunfs/root", compiled: true },
		{ directory: String.raw`B:\~BUN\root\src`, compiled: true },
		{ directory: "/home/user/reelvault/src", compiled: false },
		{ directory: String.raw`C:\reelvault\src`, compiled: false },
	])("reports $directory as compiled=$compiled", ({ directory, compiled }) => {
		expect(isCompiledExecutable(directory)).toBe(compiled);
	});
});
