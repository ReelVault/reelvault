import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { fileExists } from "@/utils/filesystem/file.utils";
import { acquireInstanceLock, releaseInstanceLock } from "./instance-lock.utils";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(async (directory) => await removeTree(directory)));
});

async function createLockPath(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-instance-lock-"));
	temporaryDirectories.push(directory);

	return join(directory, "reelvault.pid");
}

describe("acquireInstanceLock", () => {
	test("acquires the lock on a clean data directory and records its pid", async () => {
		const lockPath = await createLockPath();

		acquireInstanceLock(lockPath, { pid: 4242, isProcessAlive: () => false });

		expect(await readFile(lockPath, "utf8")).toBe("4242\n");
	});

	test("refuses a second instance while the recorded pid is alive and names that pid", async () => {
		const lockPath = await createLockPath();
		await writeFile(lockPath, "31337\n");

		expect(() => acquireInstanceLock(lockPath, { pid: 4242, isProcessAlive: (pid) => pid === 31337 })).toThrow(
			expect.objectContaining({
				category: "conflict",
				code: "instance.already_running",
				params: { pid: 31337, lockPath },
			}),
		);
		expect(await readFile(lockPath, "utf8")).toBe("31337\n");
	});

	test("takes over a lock left by a dead process", async () => {
		const lockPath = await createLockPath();
		await writeFile(lockPath, "31337\n");

		acquireInstanceLock(lockPath, { pid: 4242, isProcessAlive: (pid) => pid === 9999 });

		expect(await readFile(lockPath, "utf8")).toBe("4242\n");
	});

	test("acquires again under the same pid after an in-process restart", async () => {
		const lockPath = await createLockPath();
		acquireInstanceLock(lockPath, { pid: 4242, isProcessAlive: () => true });

		acquireInstanceLock(lockPath, { pid: 4242, isProcessAlive: () => true });

		expect(await readFile(lockPath, "utf8")).toBe("4242\n");
	});

	test("two processes racing to take over a stale lock leave exactly one holder", async () => {
		const lockPath = await createLockPath();
		await writeFile(lockPath, "31337\n");
		let nested = false;

		expect(() =>
			acquireInstanceLock(lockPath, {
				pid: 4242,
				isProcessAlive: (pid) => {
					if (pid === 31337 && !nested) {
						nested = true;
						acquireInstanceLock(lockPath, { pid: 5252, isProcessAlive: (innerPid) => innerPid === 5252 });
					}

					return pid === 5252;
				},
			}),
		).toThrow(
			expect.objectContaining({
				category: "conflict",
				code: "instance.already_running",
				params: { pid: 5252, lockPath },
			}),
		);
		expect(nested).toBe(true);
		expect(await readFile(lockPath, "utf8")).toBe("5252\n");
	});

	test("starts after a crashed process left its pid behind without releasing", async () => {
		const lockPath = await createLockPath();
		// The crashed instance: acquired, then died without a graceful release.
		acquireInstanceLock(lockPath, { pid: 31337, isProcessAlive: () => false });

		acquireInstanceLock(lockPath, { pid: 4242, isProcessAlive: (pid) => pid === 4242 });

		expect(await readFile(lockPath, "utf8")).toBe("4242\n");
	});
});

describe("releaseInstanceLock", () => {
	test("release removes the lock file it acquired", async () => {
		const lockPath = await createLockPath();
		acquireInstanceLock(lockPath, { pid: 4242, isProcessAlive: () => false });

		releaseInstanceLock(lockPath, { pid: 4242 });

		expect(await fileExists(lockPath)).toBe(false);
	});

	test("release leaves a lock recorded for another pid in place", async () => {
		const lockPath = await createLockPath();
		await writeFile(lockPath, "31337\n");

		releaseInstanceLock(lockPath, { pid: 4242 });

		expect(await readFile(lockPath, "utf8")).toBe("31337\n");
	});
});
