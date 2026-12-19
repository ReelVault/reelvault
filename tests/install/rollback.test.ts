import { afterEach, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(process.cwd(), "install", "rollback.sh");
const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** An archive layout: the live trees, the shipped script and the `.previous/` a failed update left behind. */
async function archiveRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "reelvault-rollback-"));
	roots.push(root);
	// The script is shipped beside start.sh and resolves the archive from its own location.
	await copyFile(SCRIPT, join(root, "rollback.sh"));

	return root;
}

function runRollback(root: string, dataDir: string) {
	return Bun.spawnSync({
		cmd: ["bash", join(root, "rollback.sh")],
		cwd: root,
		env: { ...Bun.env, ROOT_DIR: dataDir },
	});
}

test("restores the previous server tree and keeps the replaced one for cleanup", async () => {
	const root = await archiveRoot();
	const dataDir = join(root, "data");
	await mkdir(join(root, "server"), { recursive: true });
	await mkdir(join(root, ".previous", "server"), { recursive: true });
	await writeFile(join(root, "server", "version.txt"), "new");
	await writeFile(join(root, ".previous", "server", "version.txt"), "old");
	await writeFile(join(root, ".previous", "SERVER_VERSION"), "1.6.1");

	const result = runRollback(root, dataDir);

	expect(result.exitCode).toBe(0);
	expect(await Bun.file(join(root, "server", "version.txt")).text()).toBe("old");
	// The replaced tree is set aside, not deleted: a rollback must stay inspectable.
	const discarded = await readdir(join(root, ".update-discard"));
	expect(discarded).toHaveLength(1);
	expect(await Bun.file(join(root, ".update-discard", discarded[0] ?? "", "version.txt")).text()).toBe("new");
});

test("refuses while the recorded server process is alive", async () => {
	const root = await archiveRoot();
	const dataDir = join(root, "data");
	await mkdir(dataDir, { recursive: true });
	await mkdir(join(root, ".previous", "server"), { recursive: true });
	await writeFile(join(dataDir, "reelvault.pid"), `${process.pid}\n`);

	const result = runRollback(root, dataDir);
	const stderr = result.stderr.toString();

	expect(result.exitCode).not.toBe(0);
	expect(stderr).toContain(`the server process ${process.pid} is still running`);
	expect(await readdir(join(root, ".previous"))).toEqual(["server"]);
});

test("refuses when no previous version exists", async () => {
	const root = await archiveRoot();

	const result = runRollback(root, join(root, "data"));

	expect(result.exitCode).not.toBe(0);
	expect(result.stderr.toString()).toContain("no previous version to roll back to");
});

test("lists at most the five newest backups and still succeeds", async () => {
	const root = await archiveRoot();
	const dataDir = join(root, "data");
	await mkdir(join(root, ".previous", "server"), { recursive: true });
	await mkdir(join(dataDir, "backups"), { recursive: true });
	for (let index = 0; index < 8; index += 1) {
		await writeFile(join(dataDir, "backups", `backup-${index}.sqlite`), "");
	}

	const result = runRollback(root, dataDir);

	expect(result.exitCode).toBe(0);
	expect(
		result.stdout
			.toString()
			.split("\n")
			.filter((line) => line.includes("backup-")).length,
	).toBe(5);
});
