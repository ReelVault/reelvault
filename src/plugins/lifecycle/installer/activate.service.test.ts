import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTree } from "@/utils/filesystem/directory.utils";

import { activateStagedPackage } from "./activate.service";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

async function makeLayout(): Promise<{ stagingDirectory: string; targetDirectory: string; backupDirectory: string }> {
	const root = await mkdtemp(join(tmpdir(), "reelvault-activate-"));
	temporaryDirectories.push(root);
	const stagingDirectory = join(root, "staging");
	const targetDirectory = join(root, "org.reelvault.activate");
	const backupDirectory = join(root, "backup");
	await mkdir(stagingDirectory, { recursive: true });
	await mkdir(targetDirectory, { recursive: true });
	await writeFile(join(stagingDirectory, "pkg.txt"), "new package\n");
	await writeFile(join(targetDirectory, "pkg.txt"), "old package\n");

	return { stagingDirectory, targetDirectory, backupDirectory };
}

describe("activateStagedPackage", () => {
	test("a failed swap whose restore rename also fails keeps the swap failure as the cause", async () => {
		const { stagingDirectory, targetDirectory, backupDirectory } = await makeLayout();
		const swapFailure = new Error("rename staging failed");
		const restoreFailure = new Error("rename backup failed");
		const renamePackage = async (oldPath: string, newPath: string) => {
			if (oldPath === stagingDirectory) throw swapFailure;
			if (oldPath === backupDirectory) throw restoreFailure;

			await rename(oldPath, newPath);
		};

		let caught: unknown;
		try {
			await activateStagedPackage({ stagingDirectory, targetDirectory, backupDirectory, renamePackage });
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(AggregateError);
		if (!(caught instanceof AggregateError)) throw new Error("expected the restore failure to keep the swap failure as its cause");
		expect(caught.cause).toBe(swapFailure);
		expect(caught.errors).toEqual([restoreFailure]);
		// The old package is still in the backup directory for the startup reconciliation.
		expect(await readFile(join(backupDirectory, "pkg.txt"), "utf8")).toBe("old package\n");
		expect(existsSync(targetDirectory)).toBeFalse();
	});

	test("a failed swap puts the previous package back in place and rethrows the swap failure", async () => {
		const { stagingDirectory, targetDirectory, backupDirectory } = await makeLayout();
		const swapFailure = new Error("rename staging failed");
		const renamePackage = async (oldPath: string, newPath: string) => {
			if (oldPath === stagingDirectory) throw swapFailure;

			await rename(oldPath, newPath);
		};

		await expect(activateStagedPackage({ stagingDirectory, targetDirectory, backupDirectory, renamePackage })).rejects.toBe(swapFailure);

		expect(await readFile(join(targetDirectory, "pkg.txt"), "utf8")).toBe("old package\n");
		expect(existsSync(backupDirectory)).toBeFalse();
	});
});
