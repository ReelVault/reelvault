import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { waitFor } from "../../tests/helpers/wait.helper";
import {
	createRestartCoordinator,
	type RestartScheduleRequest,
	resolveRestartStrategy,
	swapApplicationDirs,
	swapBackApplicationDirs,
	swapDatabase,
} from "./restart-coordinator";

const roots: string[] = [];
const children: Array<Bun.Subprocess<"ignore", "ignore", "ignore">> = [];

afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null) child.kill();
	}
	for (const root of roots.splice(0)) await removeTree(root);
});

interface Layout {
	root: string;
	launchDir: string;
	dataDir: string;
	stagedPath: string;
	targetPath: string;
	markerPath: string;
	startedPath: string;
}

async function makeLayout(): Promise<Layout> {
	const root = await mkdtemp(join(tmpdir(), "rv-restart-coordinator-"));
	roots.push(root);
	const launchDir = join(root, "app");
	const dataDir = join(root, "data");
	await mkdir(launchDir, { recursive: true });
	await mkdir(dataDir, { recursive: true });

	return {
		root,
		launchDir,
		dataDir,
		stagedPath: join(dataDir, "reelvault.sqlite.restore"),
		targetPath: join(dataDir, "reelvault.sqlite"),
		markerPath: join(dataDir, "database-restore.marker.json"),
		startedPath: join(root, "started.txt"),
	};
}

async function writeStartStub(launchDir: string, startedPath: string): Promise<void> {
	const startScript = join(launchDir, "start.sh");
	await Bun.write(startScript, `#!/bin/sh\nprintf "started\n" > "${startedPath}"\n`);
	chmodSync(startScript, 0o755);
}

/** The restore registration every strategy test schedules: swap the staged database in, then record the outcome. */
function databaseSwapRequest(layout: Layout): RestartScheduleRequest {
	return {
		launchDir: layout.launchDir,
		afterExit: [swapDatabase(layout.stagedPath, layout.targetPath)],
		marker: {
			path: layout.markerPath,
			completedContent: '{"outcome":"completed"}\n',
			failedContent: '{"outcome":"failed"}\n',
		},
	};
}

/** A real process that stays alive until the test kills it, standing in for the server being replaced. */
function longRunningChild(): Bun.Subprocess<"ignore", "ignore", "ignore"> {
	const child = Bun.spawn(["sh", "-c", "sleep 60"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
	children.push(child);

	return child;
}

test("Windows takes the batch path, systemd only when it started the process, otherwise standalone", () => {
	expect(resolveRestartStrategy({ platform: "win32", systemdScope: "system", underSystemd: true })).toBe("windows");
	expect(resolveRestartStrategy({ platform: "linux", systemdScope: "system", underSystemd: true })).toBe("systemd");
	expect(resolveRestartStrategy({ platform: "linux", systemdScope: "user", underSystemd: true })).toBe("systemd");
	expect(resolveRestartStrategy({ platform: "linux", systemdScope: "system", underSystemd: false })).toBe("standalone");
	expect(resolveRestartStrategy({ platform: "linux", systemdScope: null, underSystemd: true })).toBe("standalone");
	expect(resolveRestartStrategy({ platform: "linux", systemdScope: null, underSystemd: false })).toBe("standalone");
});

test("a standalone restore swaps the database after the old process exits and relaunches the app", async () => {
	const layout = await makeLayout();
	await writeStartStub(layout.launchDir, layout.startedPath);
	await Bun.write(layout.stagedPath, "staged-database-bytes");
	await Bun.write(layout.targetPath, "live-database-bytes");
	await Bun.write(`${layout.targetPath}-wal`, "wal-bytes");
	await Bun.write(`${layout.targetPath}-shm`, "shm-bytes");
	const child = longRunningChild();
	let restartRequested = false;
	const coordinator = createRestartCoordinator({
		platform: "linux",
		pid: child.pid,
		systemdScope: () => null,
		underSystemd: () => false,
		requestRestart: () => {
			restartRequested = true;

			return true;
		},
	});

	coordinator.scheduleRestart(databaseSwapRequest(layout));

	expect(restartRequested).toBe(true);
	expect(await readFile(layout.targetPath, "utf8")).toBe("live-database-bytes");
	child.kill();
	await child.exited;
	await waitFor(() => existsSync(layout.startedPath), 5_000);

	expect(await readFile(layout.targetPath, "utf8")).toBe("staged-database-bytes");
	expect(existsSync(layout.stagedPath)).toBe(false);
	expect(existsSync(`${layout.targetPath}-wal`)).toBe(false);
	expect(existsSync(`${layout.targetPath}-shm`)).toBe(false);
	expect(await readFile(layout.markerPath, "utf8")).toBe('{"outcome":"completed"}\n');
	expect(await readFile(layout.startedPath, "utf8")).toBe("started\n");
});

test("a restore under systemd swaps after exit and restarts the unit instead of launching outside it", async () => {
	const layout = await makeLayout();
	await writeStartStub(layout.launchDir, layout.startedPath);
	await Bun.write(layout.stagedPath, "staged-database-bytes");
	await Bun.write(layout.targetPath, "live-database-bytes");
	const binDir = join(layout.root, "bin");
	await mkdir(binDir, { recursive: true });
	const callsPath = join(layout.root, "systemctl-calls.txt");
	const systemctlPath = join(binDir, "systemctl");
	await Bun.write(systemctlPath, `#!/bin/sh\nprintf "%s\n" "$*" > "${callsPath}"\n`);
	chmodSync(systemctlPath, 0o755);
	const child = longRunningChild();
	const coordinator = createRestartCoordinator({
		platform: "linux",
		pid: child.pid,
		systemdScope: () => "user",
		underSystemd: () => true,
		requestRestart: () => true,
		// The stub systemctl has to win PATH lookup inside the helper, so the test spawn pins it.
		spawnDetached: (command, args) => {
			Bun.spawn([command, ...args], {
				detached: true,
				stdio: ["ignore", "ignore", "ignore"],
				env: { PATH: `${binDir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` },
			});
		},
	});

	coordinator.scheduleRestart(databaseSwapRequest(layout));
	expect(await readFile(layout.targetPath, "utf8")).toBe("live-database-bytes");
	child.kill();
	await child.exited;
	await waitFor(
		async () =>
			existsSync(callsPath) && existsSync(layout.markerPath) && (await readFile(layout.markerPath, "utf8")) === '{"outcome":"completed"}\n',
		5_000,
	);

	expect(await readFile(layout.targetPath, "utf8")).toBe("staged-database-bytes");
	expect(await readFile(layout.markerPath, "utf8")).toBe('{"outcome":"completed"}\n');
	expect(await readFile(callsPath, "utf8")).toBe("--user restart reelvault\n");
	expect(existsSync(layout.startedPath)).toBe(false);
});

test("a restore on Windows writes a batch helper that swaps the database and copies the marker", async () => {
	const layout = await makeLayout();
	const spawned: Array<{ command: string; args: string[] }> = [];
	let restartRequested = false;
	const coordinator = createRestartCoordinator({
		platform: "win32",
		pid: 4242,
		systemdScope: () => "system",
		underSystemd: () => true,
		spawnDetached: (command, args) => {
			spawned.push({ command, args: [...args] });
		},
		requestRestart: () => {
			restartRequested = true;

			return true;
		},
	});

	coordinator.scheduleRestart(databaseSwapRequest(layout));

	const scriptPath = join(layout.launchDir, "database-restore.cmd");
	const script = await readFile(scriptPath, "utf8");
	const lines = script.split("\r\n");

	expect(spawned).toEqual([{ command: "cmd", args: ["/c", "start", "", scriptPath] }]);
	expect(restartRequested).toBe(true);
	expect(lines).toContain(`set "STAGED_0=${layout.stagedPath}"`);
	expect(lines).toContain(`set "TARGET_0=${layout.targetPath}"`);
	expect(lines).toContain('tasklist /FI "PID eq 4242" 2>NUL | find "4242" >NUL');
	expect(lines).toContain('move /y "%STAGED_0%" "%TARGET_0%" >NUL 2>&1');
	expect(lines).toContain('copy /y "%STAGED_0%" "%TARGET_0%" >NUL');
	expect(lines).toContain('copy /y "%COMPLETED_FILE%" "%MARKER%" >NUL');
	expect(lines).toContain('copy /y "%FAILED_FILE%" "%MARKER%" >NUL');
	expect(lines).toContain(String.raw`start "" "%LAUNCH_DIR%\start.bat"`);
	expect(lines).toContain('del "%~f0"');
	expect(script).not.toContain("start.sh");
	expect(script).not.toContain("systemctl");
	expect(await readFile(`${layout.markerPath}.completed`, "utf8")).toBe('{"outcome":"completed"}\n');
	expect(await readFile(`${layout.markerPath}.failed`, "utf8")).toBe('{"outcome":"failed"}\n');
});

test("a Windows update writes the directory swap script", async () => {
	const layout = await makeLayout();
	const coordinator = createRestartCoordinator({
		platform: "win32",
		pid: 4242,
		spawnDetached: () => undefined,
		requestRestart: () => true,
	});

	coordinator.scheduleRestart({
		launchDir: layout.launchDir,
		afterExit: [
			swapApplicationDirs({
				root: layout.launchDir,
				dirNames: ["server", "bun", "bin", "start.sh", "start.bat"],
				previousDir: ".previous",
				pendingDir: ".update-pending",
				pendingSubdir: "ReelVault",
				discardDir: ".update-discard",
				markerName: "SERVER_VERSION",
				markerContent: "1.0.0",
			}),
		],
	});

	const script = await readFile(join(layout.launchDir, "apply-update.cmd"), "utf8");
	const expectedLines = [
		"@echo off",
		'set "ROOT=%~dp0"',
		`set "LAUNCH_DIR=${layout.launchDir}"`,
		":wait",
		'tasklist /FI "PID eq 4242" 2>NUL | find "4242" >NUL',
		"if not errorlevel 1 ( timeout /t 1 /nobreak >NUL & goto wait )",
		// The previous cycle's marker is deleted before any tree is touched, so a script
		// stopped midway leaves no rollback point describing partly swapped trees.
		String.raw`if exist "%ROOT%\.previous\SERVER_VERSION" del "%ROOT%\.previous\SERVER_VERSION"`,
		String.raw`if not exist "%ROOT%\.previous" mkdir "%ROOT%\.previous"`,
		'set "SWAP_OK=1"',
		String.raw`if exist "%ROOT%\.update-pending\ReelVault\server" (`,
		String.raw`if exist "%ROOT%\.previous\server" del /f /q "%ROOT%\.previous\server" >NUL 2>&1`,
		String.raw`if exist "%ROOT%\.previous\server" rmdir /s /q "%ROOT%\.previous\server"`,
		String.raw`if exist "%ROOT%\server" move "%ROOT%\server" "%ROOT%\.previous\server" >NUL`,
		'if errorlevel 1 set "SWAP_OK=0"',
		String.raw`move "%ROOT%\.update-pending\ReelVault\server" "%ROOT%\server" >NUL`,
		'if errorlevel 1 set "SWAP_OK=0"',
		")",
		String.raw`if exist "%ROOT%\.update-pending\ReelVault\bun" (`,
		String.raw`if exist "%ROOT%\.previous\bun" del /f /q "%ROOT%\.previous\bun" >NUL 2>&1`,
		String.raw`if exist "%ROOT%\.previous\bun" rmdir /s /q "%ROOT%\.previous\bun"`,
		String.raw`if exist "%ROOT%\bun" move "%ROOT%\bun" "%ROOT%\.previous\bun" >NUL`,
		'if errorlevel 1 set "SWAP_OK=0"',
		String.raw`move "%ROOT%\.update-pending\ReelVault\bun" "%ROOT%\bun" >NUL`,
		'if errorlevel 1 set "SWAP_OK=0"',
		")",
		String.raw`if exist "%ROOT%\.update-pending\ReelVault\bin" (`,
		String.raw`if exist "%ROOT%\.previous\bin" del /f /q "%ROOT%\.previous\bin" >NUL 2>&1`,
		String.raw`if exist "%ROOT%\.previous\bin" rmdir /s /q "%ROOT%\.previous\bin"`,
		String.raw`if exist "%ROOT%\bin" move "%ROOT%\bin" "%ROOT%\.previous\bin" >NUL`,
		'if errorlevel 1 set "SWAP_OK=0"',
		String.raw`move "%ROOT%\.update-pending\ReelVault\bin" "%ROOT%\bin" >NUL`,
		'if errorlevel 1 set "SWAP_OK=0"',
		")",
		String.raw`if exist "%ROOT%\.update-pending\ReelVault\start.sh" (`,
		String.raw`if exist "%ROOT%\.previous\start.sh" del /f /q "%ROOT%\.previous\start.sh" >NUL 2>&1`,
		String.raw`if exist "%ROOT%\.previous\start.sh" rmdir /s /q "%ROOT%\.previous\start.sh"`,
		String.raw`if exist "%ROOT%\start.sh" move "%ROOT%\start.sh" "%ROOT%\.previous\start.sh" >NUL`,
		'if errorlevel 1 set "SWAP_OK=0"',
		String.raw`move "%ROOT%\.update-pending\ReelVault\start.sh" "%ROOT%\start.sh" >NUL`,
		'if errorlevel 1 set "SWAP_OK=0"',
		")",
		String.raw`if exist "%ROOT%\.update-pending\ReelVault\start.bat" (`,
		String.raw`if exist "%ROOT%\.previous\start.bat" del /f /q "%ROOT%\.previous\start.bat" >NUL 2>&1`,
		String.raw`if exist "%ROOT%\.previous\start.bat" rmdir /s /q "%ROOT%\.previous\start.bat"`,
		String.raw`if exist "%ROOT%\start.bat" move "%ROOT%\start.bat" "%ROOT%\.previous\start.bat" >NUL`,
		'if errorlevel 1 set "SWAP_OK=0"',
		String.raw`move "%ROOT%\.update-pending\ReelVault\start.bat" "%ROOT%\start.bat" >NUL`,
		'if errorlevel 1 set "SWAP_OK=0"',
		")",
		// The marker and both cleanups run only when every move succeeded, while the pending tree is still there.
		String.raw`if "%SWAP_OK%"=="1" if exist "%ROOT%\.update-pending" echo 1.0.0>"%ROOT%\.previous\SERVER_VERSION"`,
		String.raw`if "%SWAP_OK%"=="1" if exist "%ROOT%\.update-pending" rmdir /s /q "%ROOT%\.update-pending"`,
		String.raw`if "%SWAP_OK%"=="1" if exist "%ROOT%\.update-discard" rmdir /s /q "%ROOT%\.update-discard"`,
		String.raw`start "" "%LAUNCH_DIR%\start.bat"`,
		'del "%~f0"',
	];

	expect(script).toBe(expectedLines.join("\r\n"));
});

test("a Windows rollback writes the restore script that puts the previous directories back and clears only its marker", async () => {
	const layout = await makeLayout();
	const coordinator = createRestartCoordinator({
		platform: "win32",
		pid: 4242,
		spawnDetached: () => undefined,
		requestRestart: () => true,
	});

	coordinator.scheduleRestart({
		launchDir: layout.launchDir,
		afterExit: [
			swapBackApplicationDirs({
				root: layout.launchDir,
				dirNames: ["server", "bin"],
				previousDir: ".previous",
				discardDir: ".update-discard",
				markerName: "SERVER_VERSION",
			}),
		],
	});

	const script = await readFile(join(layout.launchDir, "apply-update.cmd"), "utf8");
	const expectedLines = [
		"@echo off",
		'set "ROOT=%~dp0"',
		`set "LAUNCH_DIR=${layout.launchDir}"`,
		":wait",
		'tasklist /FI "PID eq 4242" 2>NUL | find "4242" >NUL',
		"if not errorlevel 1 ( timeout /t 1 /nobreak >NUL & goto wait )",
		String.raw`if exist "%ROOT%\.update-discard" rmdir /s /q "%ROOT%\.update-discard"`,
		String.raw`mkdir "%ROOT%\.update-discard"`,
		'set "ROLLBACK_OK=1"',
		String.raw`if exist "%ROOT%\.previous\server" (`,
		String.raw`if exist "%ROOT%\server" move "%ROOT%\server" "%ROOT%\.update-discard\server" >NUL`,
		'if errorlevel 1 set "ROLLBACK_OK=0"',
		String.raw`move "%ROOT%\.previous\server" "%ROOT%\server" >NUL`,
		'if errorlevel 1 set "ROLLBACK_OK=0"',
		")",
		String.raw`if exist "%ROOT%\.previous\bin" (`,
		String.raw`if exist "%ROOT%\bin" move "%ROOT%\bin" "%ROOT%\.update-discard\bin" >NUL`,
		'if errorlevel 1 set "ROLLBACK_OK=0"',
		String.raw`move "%ROOT%\.previous\bin" "%ROOT%\bin" >NUL`,
		'if errorlevel 1 set "ROLLBACK_OK=0"',
		")",
		String.raw`if "%ROLLBACK_OK%"=="1" if exist "%ROOT%\.previous\SERVER_VERSION" del "%ROOT%\.previous\SERVER_VERSION"`,
		String.raw`if "%ROLLBACK_OK%"=="1" if exist "%ROOT%\.update-discard" rmdir /s /q "%ROOT%\.update-discard"`,
		String.raw`start "" "%LAUNCH_DIR%\start.bat"`,
		'del "%~f0"',
	];

	expect(script).toBe(expectedLines.join("\r\n"));
	expect(script).not.toContain(String.raw`rmdir /s /q "%ROOT%\.previous"`);
});
