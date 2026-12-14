import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
	writeFileSync(join(root, "server", "package.json"), JSON.stringify({ version: "1.0.0" }));
}

/**
 * Copies the real module to `<root>/server/src/services/updates`, the depth the updater runs at in a release layout,
 * and imports the copy. Its `@/utils/...` and `@/system/...` imports are rewritten to sit next to it, so a new
 * dependency on a util or a system helper does not break this test.
 * Regression: resolving two levels up instead of four reported `server/src` as the install root, so archive installs
 * detected as "dev" and the panel refused updates with `update.install_unsupported_install_type`.
 */
async function importReleaseLayoutModule(root: string): Promise<{ resolveInstallRoot: () => string }> {
	const moduleDir = join(root, "server", "src", "services", "updates");
	const utilsDir = join(moduleDir, "utils");
	mkdirSync(utilsDir, { recursive: true });
	const source = readFileSync(join(import.meta.dir, "update-environment.utils.ts"), "utf8");
	const module = source.replaceAll(/@\/(utils|system)\/([\w./-]+)/g, (_match, folder: string, subpath: string) => {
		const name = subpath.split("/").pop() ?? subpath;
		const targetDir = join(moduleDir, folder);
		mkdirSync(targetDir, { recursive: true });
		copyFileSync(join(import.meta.dir, "../..", folder, `${subpath}.ts`), join(targetDir, `${name}.ts`));

		return `./${folder}/${name}.ts`;
	});
	const modulePath = join(moduleDir, "update-environment.utils.ts");
	writeFileSync(modulePath, module);

	const environment: unknown = await import(modulePath);

	return environment as { resolveInstallRoot: () => string };
}

describe("detectInstallType and resolveInstallRoot", () => {
	test("resolves the install root four levels above the module", async () => {
		const root = createRoot("reelvault-archive-root-");
		const environment = await importReleaseLayoutModule(root);

		expect(environment.resolveInstallRoot()).toBe(root);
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
