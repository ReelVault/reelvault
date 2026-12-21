import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { detectInstallType, isPreviousVersionPresent } from "./update-environment.utils";

const roots: string[] = [];

afterAll(() => {
	for (const root of roots.splice(0)) removeTreeSync(root);
});

function createRoot(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	roots.push(root);

	return root;
}

function createBundledRuntime(root: string): void {
	mkdirSync(join(root, "bun"), { recursive: true });
}

function createServerManifest(root: string): void {
	mkdirSync(join(root, "server"), { recursive: true });
	writeFileSync(join(root, "server", "package.json"), JSON.stringify({ name: "reelvault-server", version: "1.0.0" }));
}

/**
 * Copies the real module to `<root>/server/src/services/updates`, the depth the updater runs at in a release layout,
 * and imports the copy. Its `@/utils/...`, `@/system/...` and `@/config/...` imports are rewritten to sit next to it,
 * so a new dependency in one of those layers does not break this test.
 * Regression: resolving two levels up instead of four reported `server/src` as the install root, so archive installs
 * detected as "dev" and the panel refused updates with `update.install_unsupported_install_type`.
 */
async function importReleaseLayoutModule(root: string): Promise<{ resolveInstallRoot: () => string }> {
	const modulePath = join(root, "server", "src", "services", "updates", "update-environment.utils.ts");
	// The copied tree keeps its bare package imports (e.g. TypeBox through env.config), so it needs the repo's modules.
	if (!existsSync(join(root, "node_modules")))
		symlinkSync(join(import.meta.dir, "../../../node_modules"), join(root, "node_modules"), "dir");
	copyWithRewrittenImports(join(import.meta.dir, "update-environment.utils.ts"), modulePath);

	const environment: unknown = await import(modulePath);

	return environment as { resolveInstallRoot: () => string };
}

/**
 * Copies one module and, recursively, every `@/utils|system|config` import it
 * makes, rewriting each to a relative path beside the copy. The copied tree
 * therefore runs without the repo's path aliases. Each target file is created
 * before its dependencies are copied, so a shared dependency lands next to
 * every importer and an import cycle stops at the already-created file.
 */
function copyWithRewrittenImports(sourcePath: string, targetPath: string): void {
	if (existsSync(targetPath)) return;
	mkdirSync(dirname(targetPath), { recursive: true });
	writeFileSync(targetPath, "");
	const source = readFileSync(sourcePath, "utf8");
	const rewritten = source
		.replaceAll(/@\/(utils|system|config)\/([\w./-]+)/g, (_match, folder: string, subpath: string) => {
			const name = subpath.split("/").pop() ?? subpath;
			copyWithRewrittenImports(join(import.meta.dir, "../..", folder, `${subpath}.ts`), join(dirname(targetPath), folder, `${name}.ts`));

			return `./${folder}/${name}.ts`;
		})
		// Sibling imports stay relative and keep their specifier: the sibling lands beside the copy.
		.replaceAll(/from "(\.\.?\/[\w./-]+)"/g, (match, specifier: string) => {
			const sibling = join(dirname(sourcePath), `${specifier}.ts`);
			if (existsSync(sibling)) copyWithRewrittenImports(sibling, join(dirname(targetPath), `${specifier}.ts`));

			return match;
		});
	writeFileSync(targetPath, rewritten);
}

describe("detectInstallType and resolveInstallRoot", () => {
	test("resolves a release layout to the root above the server tree", async () => {
		const root = createRoot("reelvault-archive-root-");
		createBundledRuntime(root);
		createServerManifest(root);
		const environment = await importReleaseLayoutModule(root);

		expect(environment.resolveInstallRoot()).toBe(root);
	});

	test("resolves a checkout-style tree to the server directory itself", async () => {
		// No bundled runtime beside it: this is a source checkout, not a release.
		const root = createRoot("reelvault-checkout-root-");
		createServerManifest(root);
		const environment = await importReleaseLayoutModule(root);

		expect(environment.resolveInstallRoot()).toBe(join(root, "server"));
	});

	test("detects archive when the bundled runtime and the server manifest are both present", () => {
		const root = createRoot("reelvault-archive-root-");
		createBundledRuntime(root);
		createServerManifest(root);

		expect(detectInstallType(root, null)).toBe("archive");
	});

	test.each([
		{ layout: "only the server manifest", bundledRuntime: false, serverManifest: true },
		{ layout: "only the bundled runtime", bundledRuntime: true, serverManifest: false },
		{ layout: "neither marker", bundledRuntime: false, serverManifest: false },
	])("detects a checkout with $layout as dev", ({ bundledRuntime, serverManifest }) => {
		const root = createRoot("reelvault-dev-root-");
		if (bundledRuntime) createBundledRuntime(root);
		if (serverManifest) createServerManifest(root);

		expect(detectInstallType(root, null)).toBe("dev");
	});

	test("reports a container install as docker even when the archive layout is present", () => {
		const root = createRoot("reelvault-archive-root-");
		createBundledRuntime(root);
		createServerManifest(root);

		expect(detectInstallType(root, "podman")).toBe("docker");
	});
});

describe("isPreviousVersionPresent", () => {
	function writeMarker(root: string, marker: string, version: string): void {
		mkdirSync(join(root, ".previous"), { recursive: true });
		writeFileSync(join(root, ".previous", marker), version);
	}

	test("a marker without any backed-up tree is not a rollback point", () => {
		const root = createRoot("reelvault-previous-marker-only-");
		writeMarker(root, "SERVER_VERSION", "1.0.0");
		writeMarker(root, "WEB_VERSION", "1.0.0");

		expect(isPreviousVersionPresent("server", root)).toBe(false);
		expect(isPreviousVersionPresent("web", root)).toBe(false);
	});

	test("a marker over a backed-up tree is a rollback point", () => {
		const root = createRoot("reelvault-previous-with-tree-");
		writeMarker(root, "SERVER_VERSION", "1.0.0");
		mkdirSync(join(root, ".previous", "server"), { recursive: true });
		writeMarker(root, "WEB_VERSION", "1.0.0");
		mkdirSync(join(root, ".previous", "web"), { recursive: true });

		expect(isPreviousVersionPresent("server", root)).toBe(true);
		expect(isPreviousVersionPresent("web", root)).toBe(true);
	});

	test("backed-up trees without a marker are not a rollback point", () => {
		const root = createRoot("reelvault-previous-tree-only-");
		mkdirSync(join(root, ".previous", "server"), { recursive: true });

		expect(isPreviousVersionPresent("server", root)).toBe(false);
	});
});
