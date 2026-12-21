import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTree } from "@/utils/filesystem/directory.utils";

import { calculateDirectoryIntegrity, calculateDirectoryIntegrityWithSymlinkCheck } from "./directory-hash.utils";

const temporaryDirectories: string[] = [];

/**
 * The sha256 digests of the fixture package. They were computed outside the
 * implementation: a SHA-256 over the documented byte stream (entries sorted by
 * name, a `directory:<path>\0` or `file:<path>\0` marker before each entry, then
 * the file bytes). The literals pin that format, not what the code prints.
 */
const BASE_PACKAGE_DIGEST = "sha256-fRJGcxBSmbA0L7vJB9bkHoByuCmuIr0VoFhL+nJ5ceM=";
const EDITED_PACKAGE_DIGEST = "sha256-7WwYRv/Txkc4HIZfBJPki8fIU0/Kea4iPwrGB/zVQ/Q=";
const RENAMED_PACKAGE_DIGEST = "sha256-9rrdEmLFNv+VqkJYaezOpCNwBK2XiSaUjnjRjac6NWE=";
const NESTED_CONFIG_DIGEST = "sha256-CulNNB9SZiVkpA2UMa6ZnXKDYa/DiBWdfTPst1kO47U=";
const EMPTY_PACKAGE_DIGEST = "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";
/** The base package plus an `assets/big.bin` of 2 MiB pattern bytes ((i * 31 + 7) & 0xff, 1 MiB written twice). */
const BIG_FILE_PACKAGE_DIGEST = "sha256-Kb1YiNr3YiSmNwcWNcFTmFR7coQ3I8mFYUXvuD3GBpI=";

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

async function createPackage(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "reelvault-dirhash-"));
	temporaryDirectories.push(root);
	const pkg = join(root, "pkg");
	await mkdir(join(pkg, "assets"), { recursive: true });
	await writeFile(join(pkg, "plugin.json"), '{"id":"x"}\n');
	await writeFile(join(pkg, "index.mjs"), "export default { setup() {} };\n");
	await writeFile(join(pkg, "assets", "data.bin"), "0123456789".repeat(100));

	return pkg;
}

describe("calculateDirectoryIntegrity", () => {
	test("produces a deterministic sha256 digest for identical trees", async () => {
		const first = await calculateDirectoryIntegrity(await createPackage());
		const second = await calculateDirectoryIntegrity(await createPackage());

		expect(first).toBe(BASE_PACKAGE_DIGEST);
		expect(second).toBe(BASE_PACKAGE_DIGEST);
	});

	test("changes when file content or structure changes", async () => {
		const base = await createPackage();
		const edited = await createPackage();
		await writeFile(join(edited, "index.mjs"), "export default { setup() { return 2; } };\n");
		const renamed = await createPackage();
		await writeFile(join(renamed, "moved.mjs"), await Bun.file(join(renamed, "index.mjs")).text());
		await rm(join(renamed, "index.mjs"));

		expect(await calculateDirectoryIntegrity(base)).toBe(BASE_PACKAGE_DIGEST);
		expect(await calculateDirectoryIntegrity(edited)).toBe(EDITED_PACKAGE_DIGEST);
		expect(await calculateDirectoryIntegrity(renamed)).toBe(RENAMED_PACKAGE_DIGEST);
	});

	test("excludes the mutable admin config.json at the package root only", async () => {
		const base = await createPackage();
		const withRootConfig = await createPackage();
		await writeFile(join(withRootConfig, "config.json"), '{"apiKey":"secret"}\n');
		const withNestedConfig = await createPackage();
		await writeFile(join(withNestedConfig, "assets", "config.json"), '{"apiKey":"secret"}\n');

		expect(await calculateDirectoryIntegrity(base)).toBe(BASE_PACKAGE_DIGEST);
		expect(await calculateDirectoryIntegrity(withRootConfig)).toBe(BASE_PACKAGE_DIGEST);
		expect(await calculateDirectoryIntegrity(withNestedConfig)).toBe(NESTED_CONFIG_DIGEST);
	});

	test("rejects unsupported filesystem entries such as symlinks", async () => {
		const pkg = await createPackage();
		await symlink(join(pkg, "plugin.json"), join(pkg, "linked.mjs"));

		await expect(calculateDirectoryIntegrity(pkg)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.package_entry_unsupported",
		});
	});
});

describe("calculateDirectoryIntegrityWithSymlinkCheck", () => {
	test("hashes a clean package and excludes the mutable root config", async () => {
		const base = await createPackage();
		const withRootConfig = await createPackage();
		await writeFile(join(withRootConfig, "config.json"), '{"apiKey":"secret"}\n');

		expect(await calculateDirectoryIntegrityWithSymlinkCheck(base)).toBe(BASE_PACKAGE_DIGEST);
		expect(await calculateDirectoryIntegrityWithSymlinkCheck(withRootConfig)).toBe(BASE_PACKAGE_DIGEST);
	});

	test("hashes a config.json nested below the root", async () => {
		const pkg = await createPackage();
		await writeFile(join(pkg, "assets", "config.json"), '{"apiKey":"secret"}\n');

		expect(await calculateDirectoryIntegrityWithSymlinkCheck(pkg)).toBe(NESTED_CONFIG_DIGEST);
	});

	test("streams a multi-megabyte file into the same digest", async () => {
		const pkg = await createPackage();
		const chunk = Buffer.alloc(1024 * 1024);
		for (let index = 0; index < chunk.length; index++) chunk[index] = (index * 31 + 7) & 0xff;
		await writeFile(join(pkg, "assets", "big.bin"), Buffer.concat([chunk, chunk]));

		expect(await calculateDirectoryIntegrityWithSymlinkCheck(pkg)).toBe(BIG_FILE_PACKAGE_DIGEST);
	});

	test("hashes an empty package directory", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dirhash-"));
		temporaryDirectories.push(root);
		const empty = join(root, "empty");
		await mkdir(empty);

		expect(await calculateDirectoryIntegrityWithSymlinkCheck(empty)).toBe(EMPTY_PACKAGE_DIGEST);
	});
});

describe("calculateDirectoryIntegrityWithSymlinkCheck refusals", () => {
	test("refuses a missing package directory", async () => {
		const pkg = await createPackage();

		await expect(calculateDirectoryIntegrityWithSymlinkCheck(join(pkg, "missing"))).rejects.toMatchObject({
			category: "validation",
			code: "plugin.source_missing",
		});
	});

	test("refuses a package with a symbolic link at its root", async () => {
		const pkg = await createPackage();
		await symlink(join(pkg, "plugin.json"), join(pkg, "linked.mjs"));

		await expect(calculateDirectoryIntegrityWithSymlinkCheck(pkg)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.package_symlink_invalid",
		});
	});

	test("refuses a package with a symbolic link nested in a subdirectory", async () => {
		const pkg = await createPackage();
		await symlink(join(pkg, "plugin.json"), join(pkg, "assets", "linked.json"));

		await expect(calculateDirectoryIntegrityWithSymlinkCheck(pkg)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.package_symlink_invalid",
		});
	});

	test("refuses a symbolic link named config.json at the package root", async () => {
		const pkg = await createPackage();
		await symlink(join(pkg, "plugin.json"), join(pkg, "config.json"));

		await expect(calculateDirectoryIntegrityWithSymlinkCheck(pkg)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.package_symlink_invalid",
		});
	});

	test("refuses a symbolic link inside the excluded root config directory", async () => {
		const pkg = await createPackage();
		await mkdir(join(pkg, "config.json"));
		await symlink(join(pkg, "plugin.json"), join(pkg, "config.json", "linked"));

		await expect(calculateDirectoryIntegrityWithSymlinkCheck(pkg)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.package_symlink_invalid",
		});
	});

	test("accepts unsupported entries inside the excluded root config directory", async () => {
		const pkg = await createPackage();
		await mkdir(join(pkg, "config.json"));
		await Bun.spawn(["mkfifo", join(pkg, "config.json", "pipe")]).exited;

		expect(await calculateDirectoryIntegrityWithSymlinkCheck(pkg)).toBe(BASE_PACKAGE_DIGEST);
	});

	test("refuses an unsupported entry in an otherwise clean package", async () => {
		const pkg = await createPackage();
		await Bun.spawn(["mkfifo", join(pkg, "pipe")]).exited;

		await expect(calculateDirectoryIntegrityWithSymlinkCheck(pkg)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.package_entry_unsupported",
		});
	});

	test("refuses an unsupported entry sorting before a symbolic link with the symbolic link error", async () => {
		const pkg = await createPackage();
		await Bun.spawn(["mkfifo", join(pkg, "aaa-pipe")]).exited;
		await symlink(join(pkg, "plugin.json"), join(pkg, "zzz-link"));

		await expect(calculateDirectoryIntegrityWithSymlinkCheck(pkg)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.package_symlink_invalid",
		});
	});

	test("refuses an unreadable file sorting before a symbolic link with the symbolic link error", async () => {
		const pkg = await createPackage();
		await writeFile(join(pkg, "aaa-secret.txt"), "secret");
		await chmod(join(pkg, "aaa-secret.txt"), 0o000);
		await symlink(join(pkg, "plugin.json"), join(pkg, "zzz-link"));

		await expect(calculateDirectoryIntegrityWithSymlinkCheck(pkg)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.package_symlink_invalid",
		});
	});
});
