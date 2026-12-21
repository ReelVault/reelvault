import { afterEach, describe, expect, test } from "bun:test";
import { utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { removeTree } from "@/utils/filesystem/directory.utils";
import { fileExists } from "@/utils/filesystem/file.utils";

import { acquireInstanceLock, releaseInstanceLock, restoreQuarantinedLock } from "./instance-lock.utils";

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

describe("acquireInstanceLock stale takeover cleanup", () => {
	test("three processes racing to take over a stale lock leave exactly one holder", async () => {
		const lockPath = await createLockPath();
		await writeFile(lockPath, "31337\n");
		const livePids = new Set([100, 200, 300]);
		const outcomes: Array<{ pid: number; acquired: boolean; code?: string }> = [];

		const runActor = (actorPid: number, startNext?: () => void): void => {
			let trigger = startNext;
			try {
				acquireInstanceLock(lockPath, {
					pid: actorPid,
					isProcessAlive: (pid) => {
						if (pid === 31337 && trigger) {
							const next = trigger;
							trigger = undefined;
							next();

							return false;
						}

						return livePids.has(pid);
					},
				});
				outcomes.push({ pid: actorPid, acquired: true });
			} catch (error) {
				const code = error instanceof Error && "code" in error ? String(error.code) : undefined;
				outcomes.push({ pid: actorPid, acquired: false, ...(code ? { code } : {}) });
			}
		};

		runActor(100, () => {
			runActor(200, () => {
				runActor(300);
			});
		});

		expect(outcomes.filter((outcome) => outcome.acquired).map((outcome) => outcome.pid)).toEqual([300]);
		expect(outcomes.filter((outcome) => !outcome.acquired).every((outcome) => outcome.code === "instance.already_running")).toBe(true);
		expect(await readFile(lockPath, "utf8")).toBe("300\n");
	});

	test("a restore that loses to a competing lock keeps the quarantined copy for the sweep", async () => {
		const lockPath = await createLockPath();
		const quarantinePath = `${lockPath}.4242.quarantine.stale`;
		await writeFile(lockPath, "5252\n");
		await writeFile(quarantinePath, "4242\n");

		expect(restoreQuarantinedLock(quarantinePath, lockPath)).toBe(false);

		expect(await readFile(lockPath, "utf8")).toBe("5252\n");
		expect(await readFile(quarantinePath, "utf8")).toBe("4242\n");
	});

	test("sweeps old lock scratch files while keeping fresh ones and unrelated files", async () => {
		const lockPath = await createLockPath();
		const directory = dirname(lockPath);
		const oldScratch = [join(directory, "reelvault.pid.1.old.tmp"), join(directory, "reelvault.pid.2.old.stale")];
		const freshScratch = [join(directory, "reelvault.pid.3.fresh.tmp"), join(directory, "reelvault.pid.4.fresh.stale")];
		const unrelated = [join(directory, "reelvault.pid.notes.txt"), join(directory, "unrelated.tmp")];
		for (const path of [...oldScratch, ...freshScratch, ...unrelated]) writeFileSync(path, "scratch");
		const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
		for (const path of oldScratch) utimesSync(path, oldTime, oldTime);

		acquireInstanceLock(lockPath, { pid: 4242, isProcessAlive: () => false });

		for (const path of oldScratch) expect(await fileExists(path)).toBe(false);
		for (const path of [...freshScratch, ...unrelated]) expect(await fileExists(path)).toBe(true);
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
