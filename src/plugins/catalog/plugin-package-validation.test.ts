import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTree } from "@/utils/filesystem/directory.utils";

import { archiveValidationFailure, validatePluginPackage } from "./plugin-package.validator";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

const DEFAULT_FILES: Record<string, string> = { "index.mjs": "export default {};" };

async function createPackage(manifest: Record<string, unknown> | null, files: Record<string, string> = DEFAULT_FILES) {
	const root = await mkdtemp(join(tmpdir(), "reelvault-plugin-validation-"));
	temporaryDirectories.push(root);
	await mkdir(root, { recursive: true });
	if (manifest) {
		await writeFile(
			join(root, "plugin.json"),
			JSON.stringify({
				id: "org.reelvault.validated",
				name: "Validated",
				version: "2.0.0",
				entry: "./index.mjs",
				capabilities: ["eventHandler"],
				...manifest,
			}),
		);
	}
	for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);

	return root;
}

describe("validatePluginPackage", () => {
	test("reports a valid package as installable, with no issues", async () => {
		const root = await createPackage({});

		await expect(validatePluginPackage(root, [])).resolves.toEqual({
			valid: true,
			pluginId: "org.reelvault.validated",
			version: "2.0.0",
			direction: "install",
			issues: [],
		});
	});

	test("blocks a package whose manifest cannot be read", async () => {
		const root = await createPackage(null);

		const result = await validatePluginPackage(root, []);

		expect(result.valid).toBe(false);
		expect(result.issues).toEqual([expect.objectContaining({ severity: "error", code: "plugin.manifest_missing" })]);
	});

	test("blocks a package whose entry point is missing", async () => {
		const root = await createPackage({ entry: "./missing.mjs" }, {});

		const result = await validatePluginPackage(root, []);

		expect(result.valid).toBe(false);
		expect(result.issues).toEqual([expect.objectContaining({ severity: "error", code: "plugin.entry_missing" })]);
	});

	test("blocks a package that needs a newer server", async () => {
		const root = await createPackage({ minServerVersion: "999.0.0" });

		const result = await validatePluginPackage(root, []);

		expect(result.valid).toBe(false);
		expect(result.issues.map((item) => item.code)).toEqual(["plugin.server_too_old"]);
	});

	test("keeps a package with a malformed interface manifest installable and warns about it", async () => {
		const root = await createPackage({}, { "index.mjs": "export default {};", "ui.json": "{ not json" });

		const result = await validatePluginPackage(root, []);

		expect(result.valid).toBe(true);
		expect(result.issues).toEqual([expect.objectContaining({ severity: "warning", code: "plugin.ui_manifest_invalid" })]);
	});

	test("warns about an interface manifest whose schemaRef file is missing, as the loader would refuse it", async () => {
		const uiManifest = {
			name: "UI",
			version: "1.0.0",
			pages: [{ id: "home", path: "home", name: "Home", schemaRef: "./missing.schema.json" }],
		};
		const root = await createPackage({}, { "index.mjs": "export default {};", "ui.json": JSON.stringify(uiManifest) });

		const result = await validatePluginPackage(root, []);

		expect(result.valid).toBe(true);
		expect(result.issues).toEqual([expect.objectContaining({ severity: "warning", code: "plugin.ui.schema_ref_missing" })]);
	});

	test("describes a replacement of an installed version and warns when it is a downgrade", async () => {
		const root = await createPackage({ version: "1.0.0" });

		const result = await validatePluginPackage(root, [{ id: "org.reelvault.validated", version: "2.0.0" }]);

		expect(result).toMatchObject({ valid: true, installedVersion: "2.0.0", direction: "downgrade" });
		expect(result.issues).toEqual([expect.objectContaining({ severity: "warning", code: "plugin.version_downgrade" })]);
	});

	test("keeps the specific code and parameters of a manifest error, so the report can name the field", async () => {
		const root = await createPackage({ id: "bad id!" });

		const result = await validatePluginPackage(root, []);

		expect(result.valid).toBe(false);
		expect(result.issues).toEqual([expect.objectContaining({ severity: "error", code: "plugin.id_invalid", params: { id: "bad id!" } })]);
	});

	test("keeps the field of an interface manifest error in the warning", async () => {
		const uiManifest = { name: "UI", version: "1.0.0", pages: "home" };
		const root = await createPackage({}, { "index.mjs": "export default {};", "ui.json": JSON.stringify(uiManifest) });

		const result = await validatePluginPackage(root, []);

		expect(result.valid).toBe(true);
		expect(result.issues).toEqual([
			expect.objectContaining({ severity: "warning", code: "plugin.ui.field_not_array", params: { field: "pages" } }),
		]);
	});

	test("reports a missing interface field with the interface code, not the plugin.json one", async () => {
		const root = await createPackage({}, { "index.mjs": "export default {};", "ui.json": JSON.stringify({ version: "1.0.0" }) });

		const result = await validatePluginPackage(root, []);

		expect(result.issues).toEqual([
			expect.objectContaining({ severity: "warning", code: "plugin.ui.field_not_string", params: { field: "ui.name" } }),
		]);
	});
});

describe("validatePluginPackage manifest v2", () => {
	test("keeps a valid manifest v2 package installable", async () => {
		const root = await createPackage({
			apiVersion: 2,
			isolation: "in-process",
			permissions: [
				{ name: "eventHandler", reason: "observe library events" },
				{ name: "httpFetch", reason: "fetch cover art" },
			],
			hosts: ["https://api.example.com"],
			quotas: { httpRequestsPerMinute: 60 },
			checksum: `sha256-${"a".repeat(64)}`,
		});

		await expect(validatePluginPackage(root, [])).resolves.toMatchObject({ valid: true, issues: [] });
	});

	test("keeps a v2 package that opts into worker isolation installable", async () => {
		const root = await createPackage({
			apiVersion: 2,
			isolation: "worker",
			permissions: [{ name: "eventHandler", reason: "observe library events" }],
		});

		await expect(validatePluginPackage(root, [])).resolves.toMatchObject({ valid: true, issues: [] });
	});

	test("blocks a v2 package whose capabilities have no permissions", async () => {
		const root = await createPackage({ apiVersion: 2 });

		const result = await validatePluginPackage(root, []);

		expect(result.valid).toBe(false);
		expect(result.issues).toEqual([expect.objectContaining({ severity: "error", code: "plugin.permission_required" })]);
	});

	test("blocks a dry run for a package whose isolation the host cannot run", async () => {
		const root = await createPackage({ apiVersion: 2, isolation: "wasm" });

		const result = await validatePluginPackage(root, []);

		expect(result.valid).toBe(false);
		expect(result.issues).toEqual([expect.objectContaining({ severity: "error", code: "plugin.isolation_unsupported" })]);
	});
});

describe("archiveValidationFailure", () => {
	test("reports an archive that could not be unpacked as an invalid archive", () => {
		expect(archiveValidationFailure(new Error("not a zip"))).toEqual({
			valid: false,
			issues: [expect.objectContaining({ severity: "error", code: "plugin.archive_invalid" })],
		});
	});
});
