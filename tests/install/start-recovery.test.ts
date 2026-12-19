import { afterEach, expect, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(process.cwd(), "install");
const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function archiveRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "reelvault-start-recovery-"));
	roots.push(root);
	await copyFile(join(ROOT, "start.sh"), join(root, "start.sh"));
	await copyFile(join(ROOT, "rollback.sh"), join(root, "rollback.sh"));
	await chmod(join(root, "start.sh"), 0o755);

	return root;
}

async function writeBunScript(path: string, marker: string): Promise<void> {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, `#!/usr/bin/env bash\nprintf "${marker}\\n" > "$(cd "$(dirname "$0")/.." && pwd)/launched.txt"\n`);
	await chmod(path, 0o755);
}

async function interruptedServerRoot(): Promise<string> {
	const root = await archiveRoot();
	// The live launcher exists, but bun and server were moved aside mid-swap.
	await mkdir(join(root, ".previous", "server"), { recursive: true });
	await writeFile(join(root, ".previous", "server", "package.json"), JSON.stringify({ version: "1.0.0" }));
	await writeBunScript(join(root, ".previous", "bun", "bun"), "old-bun-ran");
	await writeFile(join(root, ".previous", "SERVER_VERSION"), "1.0.0");
	await writeFile(
		join(root, ".previous", "SERVER_META.json"),
		JSON.stringify({ version: "1.0.0", backupFileName: "reelvault_backup_pre_update.sqlite" }),
	);
	await writeFile(join(root, ".previous", "SERVER_SWAP"), "");

	return root;
}

function runStart(root: string) {
	return Bun.spawnSync({
		cmd: ["bash", join(root, "start.sh")],
		cwd: root,
		env: { ...Bun.env, ROOT_DIR: join(root, "data") },
	});
}

test("the launcher recovers an interrupted POSIX server swap before starting", async () => {
	const root = await interruptedServerRoot();

	const result = runStart(root);

	expect(result.exitCode).toBe(0);
	expect(await Bun.file(join(root, "launched.txt")).text()).toBe("old-bun-ran\n");
	expect(JSON.parse(await Bun.file(join(root, "server", "package.json")).text())).toMatchObject({ version: "1.0.0" });
	expect(await readdir(join(root, ".previous"))).toEqual([]);
	expect(result.stdout.toString()).toContain("reelvault_backup_pre_update.sqlite");
});

test("a stale backup from an earlier update is discarded and the live version is preserved", async () => {
	const root = await archiveRoot();
	// Live app is 2.0.0; .previous still holds an older 1.9.0 rollback point while the
	// new swap marker names the replaced live version 2.0.0 (crash before the first move).
	await mkdir(join(root, "server"), { recursive: true });
	await writeFile(join(root, "server", "package.json"), JSON.stringify({ version: "2.0.0" }));
	await writeBunScript(join(root, "bun", "bun"), "live-bun-ran");
	await mkdir(join(root, ".previous", "server"), { recursive: true });
	await writeFile(join(root, ".previous", "server", "package.json"), JSON.stringify({ version: "1.9.0" }));
	await writeFile(join(root, ".previous", "SERVER_VERSION"), "2.0.0");
	await writeFile(join(root, ".previous", "SERVER_META.json"), JSON.stringify({ version: "2.0.0" }));
	await writeFile(join(root, ".previous", "SERVER_SWAP"), "");

	const result = runStart(root);

	expect(result.exitCode).toBe(0);
	expect(await Bun.file(join(root, "launched.txt")).text()).toBe("live-bun-ran\n");
	expect(JSON.parse(await Bun.file(join(root, "server", "package.json")).text())).toMatchObject({ version: "2.0.0" });
	expect(await readdir(join(root, ".previous"))).toEqual([]);
});

test("recovering an interrupted server swap leaves the web rollback point untouched", async () => {
	const root = await interruptedServerRoot();
	await mkdir(join(root, ".previous", "web"), { recursive: true });
	await writeFile(join(root, ".previous", "web", "index.html"), "<html>web v0.1.0</html>");
	await writeFile(join(root, ".previous", "WEB_VERSION"), "0.1.0");
	await writeFile(join(root, ".previous", "WEB_META.json"), JSON.stringify({ version: "0.1.0" }));
	await mkdir(join(root, "web"), { recursive: true });
	await writeFile(join(root, "web", "index.html"), "<html>web v0.2.0</html>");

	const result = runStart(root);

	expect(result.exitCode).toBe(0);
	expect(await Bun.file(join(root, "launched.txt")).text()).toBe("old-bun-ran\n");
	expect(JSON.parse(await Bun.file(join(root, "server", "package.json")).text())).toMatchObject({ version: "1.0.0" });
	expect(await Bun.file(join(root, "web", "index.html")).text()).toBe("<html>web v0.2.0</html>");
	expect(await Bun.file(join(root, ".previous", "web", "index.html")).text()).toBe("<html>web v0.1.0</html>");
	expect(await Bun.file(join(root, ".previous", "WEB_VERSION")).text()).toBe("0.1.0");
	expect(await Bun.file(join(root, ".previous", "WEB_META.json")).exists()).toBeTrue();
	expect((await readdir(join(root, ".previous"))).toSorted()).toEqual(["web", "WEB_VERSION", "WEB_META.json"].toSorted());
});

test("the launcher recovers an interrupted web swap before starting the server", async () => {
	const root = await archiveRoot();
	await writeBunScript(join(root, "bun", "bun"), "live-bun-ran");
	await mkdir(join(root, "web"), { recursive: true });
	await writeFile(join(root, "web", "index.html"), "<html>web v0.2.0</html>");
	await mkdir(join(root, ".previous", "web"), { recursive: true });
	await writeFile(join(root, ".previous", "web", "index.html"), "<html>web v0.1.0</html>");
	await writeFile(join(root, ".previous", "web", "version.json"), JSON.stringify({ version: "0.1.0" }));
	await writeFile(join(root, ".previous", "WEB_VERSION"), "0.1.0");
	await writeFile(join(root, ".previous", "WEB_META.json"), JSON.stringify({ version: "0.1.0" }));
	await writeFile(join(root, ".previous", "WEB_SWAP"), "");

	const result = runStart(root);

	expect(result.exitCode).toBe(0);
	expect(await Bun.file(join(root, "launched.txt")).text()).toBe("live-bun-ran\n");
	expect(await Bun.file(join(root, "web", "index.html")).text()).toBe("<html>web v0.1.0</html>");
	expect(await readdir(join(root, ".previous"))).toEqual([]);
});
