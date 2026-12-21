// blocks: ok-file — writes a restart script and marker payloads of a few lines just before the process exits
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { systemdNotify } from "@/config/env.config";
import { detach } from "@/utils/async/promise.utils";
import { restrictToOwnerSync } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { isShutdownInProgress, requestApplicationRestart } from "./shutdown.service";
import { detectSystemdScope, type SystemdScope } from "./systemd-scope.utils";

const RESTART_FALLBACK_MS = 10_000;
const logger = createLogger("ServerRestart");

export type RestartStrategyKind = "systemd" | "windows" | "standalone";

export interface RestartDetection {
	platform: string;
	systemdScope: SystemdScope | null;
	underSystemd: boolean;
}

/** A unit file can remain installed after the server was started by hand or in a container. */
function isRunningUnderSystemd(): boolean {
	return Boolean(systemdNotify.socketPath ?? systemdNotify.invocationId);
}

/** Systemd owns the stop/start pair only for a process it actually started. */
export function shouldRequestSystemdRestart(scope: SystemdScope | null, underSystemd: boolean): boolean {
	return scope !== null && underSystemd;
}

/** Windows always takes the batch-script path; systemd only when it started this process; otherwise a detached shell helper relaunches. */
export function resolveRestartStrategy(detection: RestartDetection): RestartStrategyKind {
	if (detection.platform === "win32") return "windows";
	if (shouldRequestSystemdRestart(detection.systemdScope, detection.underSystemd)) return "systemd";

	return "standalone";
}

/** After this process exits, move the staged database over the live one (removing WAL/SHM sidecars on success). */
export interface SwapDatabaseAction {
	kind: "swapDatabase";
	stagedPath: string;
	targetPath: string;
}

/**
 * After this process exits on Windows, move the pending application directories into place.
 * POSIX callers swap in-process before scheduling (running files are unlocked there), so on
 * POSIX this action renders nothing; the Windows batch script is the deferred swap.
 * The script deletes the previous cycle's marker first, then writes the replaced-version
 * marker itself only after every move succeeded and while the pending tree is still there:
 * the marker must describe the trees in `.previous/`, so an interrupted script leaves no
 * rollback point instead of a stale one, and it is created together with the swap it
 * belongs to, never in the still-running process beforehand.
 */
export interface SwapApplicationDirsAction {
	kind: "swapApplicationDirs";
	root: string;
	dirNames: readonly string[];
	previousDir: string;
	pendingDir: string;
	pendingSubdir: string;
	discardDir: string;
	markerName: string;
	markerContent: string;
}

/**
 * After this process exits on Windows, move the backed-up application directories back into place.
 * Each name moves only when its backup exists — a name never backed up (the bundled `bin/` of a `-full`
 * install) stays live, exactly as the POSIX rollback leaves it. The displaced live trees go to the discard
 * area, the replaced-version marker is deleted, and `.previous/` itself survives for the other component.
 */
export interface SwapBackApplicationDirsAction {
	kind: "swapBackApplicationDirs";
	root: string;
	dirNames: readonly string[];
	previousDir: string;
	discardDir: string;
	markerName: string;
}

export type PostExitAction = SwapDatabaseAction | SwapApplicationDirsAction | SwapBackApplicationDirsAction;

export function swapDatabase(stagedPath: string, targetPath: string): SwapDatabaseAction {
	return { kind: "swapDatabase", stagedPath, targetPath };
}

export function swapApplicationDirs(action: Omit<SwapApplicationDirsAction, "kind">): SwapApplicationDirsAction {
	return { kind: "swapApplicationDirs", ...action };
}

export function swapBackApplicationDirs(action: Omit<SwapBackApplicationDirsAction, "kind">): SwapBackApplicationDirsAction {
	return { kind: "swapBackApplicationDirs", ...action };
}

/** Written by the post-exit helper: the completed or failed contents land at `path` once the actions settle. */
export interface RestartMarkerRequest {
	path: string;
	completedContent: string;
	failedContent: string;
}

export interface RestartScheduleRequest {
	afterExit?: readonly PostExitAction[] | undefined;
	marker?: RestartMarkerRequest | undefined;
	/** Directory holding `start.sh`/`start.bat`; also where the Windows script is written. Defaults to the process working directory. */
	launchDir?: string | undefined;
}

export interface RestartCoordinator {
	scheduleRestart(request: RestartScheduleRequest): void;
}

type SpawnDetached = (command: string, args: readonly string[]) => void;
type WriteTextFile = (path: string, content: string) => void;

export interface RestartCoordinatorDependencies {
	platform?: string | undefined;
	pid?: number | undefined;
	systemdScope?: (() => SystemdScope | null) | undefined;
	underSystemd?: (() => boolean) | undefined;
	spawnDetached?: SpawnDetached | undefined;
	requestRestart?: (() => boolean) | undefined;
	isShutdownInProgress?: (() => boolean) | undefined;
	fallbackMs?: number | undefined;
	writeFile?: WriteTextFile | undefined;
}

interface CoordinatorRuntime {
	platform: string;
	pid: number;
	systemdScope: () => SystemdScope | null;
	underSystemd: () => boolean;
	spawnDetached: SpawnDetached;
	requestRestart: () => boolean;
	isShutdownInProgress: () => boolean;
	fallbackMs: number;
	writeFile: WriteTextFile;
}

function spawnDetached(command: string, args: readonly string[]): void {
	Bun.spawn([command, ...args], {
		detached: true,
		stdio: ["ignore", "ignore", "ignore"],
	});
}

/** Markers and helper scripts describe a restore or update; they are written owner-only. */
function writeOwnerOnlyFile(path: string, content: string): void {
	writeFileSync(path, content, { mode: 0o600 });
	restrictToOwnerSync(path);
}

function resolveRuntime(dependencies: RestartCoordinatorDependencies): CoordinatorRuntime {
	return {
		platform: dependencies.platform ?? process.platform,
		pid: dependencies.pid ?? process.pid,
		systemdScope: dependencies.systemdScope ?? detectSystemdScope,
		underSystemd: dependencies.underSystemd ?? isRunningUnderSystemd,
		spawnDetached: dependencies.spawnDetached ?? spawnDetached,
		requestRestart: dependencies.requestRestart ?? requestApplicationRestart,
		isShutdownInProgress: dependencies.isShutdownInProgress ?? isShutdownInProgress,
		fallbackMs: dependencies.fallbackMs ?? RESTART_FALLBACK_MS,
		writeFile: dependencies.writeFile ?? writeOwnerOnlyFile,
	};
}

type PosixRelaunch = { kind: "exec" } | { kind: "systemd"; scope: SystemdScope };

interface PosixPlan {
	/** Spawn arguments with a placeholder at index 1 for the script being built. `$1` is the pid; actions, marker and launch directory follow in that order. */
	args: string[];
	actionIndexes: Array<{ staged: number; target: number } | null>;
	markerIndexes: { path: number; completed: number; failed: number } | undefined;
	launchIndex: number;
}

function planPosixArgs(request: RestartScheduleRequest, pid: number): PosixPlan {
	let nextIndex = 2;
	const take = (): number => {
		const value = nextIndex;
		nextIndex++;

		return value;
	};
	const actions = request.afterExit ?? [];
	const actionIndexes = actions.map((action) => {
		if (action.kind !== "swapDatabase") return null;

		return { staged: take(), target: take() };
	});
	let markerIndexes: PosixPlan["markerIndexes"];
	if (request.marker) markerIndexes = { path: take(), completed: take(), failed: take() };
	const launchIndex = take();
	const values: string[] = [];
	for (const action of actions) {
		if (action.kind === "swapDatabase") values.push(action.stagedPath, action.targetPath);
	}
	if (request.marker) values.push(request.marker.path, request.marker.completedContent, request.marker.failedContent);
	values.push(request.launchDir ?? process.cwd());

	return { args: ["-c", "", "sh", String(pid), ...values], actionIndexes, markerIndexes, launchIndex };
}

/**
 * The staged database replaces the live file by rename. When the rename fails, the
 * fallback copies into a sibling temp file, fsyncs it and renames it over the live file,
 * so an interrupted copy can never leave the live database half-written. Sidecars go
 * only after the replacement succeeded.
 */
function posixSwapDatabaseSnippet(indexes: { staged: number; target: number } | null | undefined): string {
	const staged = indexes?.staged ?? 0;
	const target = indexes?.target ?? 0;

	return `if [ -e "$${staged}" ] && { [ ! -e "$${target}" ] || [ -w "$${target}" ]; }; then if mv "$${staged}" "$${target}" 2>/dev/null; then rm -f "$${staged}" "$${target}-wal" "$${target}-shm"; else tmp="$${target}.restore-copy"; rm -f "$tmp"; if cp "$${staged}" "$tmp" && sync && mv "$tmp" "$${target}"; then rm -f "$${staged}" "$${target}-wal" "$${target}-shm"; else rm -f "$tmp"; false; fi; fi; else false; fi`;
}

function posixSnippet(action: PostExitAction, indexes: { staged: number; target: number } | null | undefined): string {
	if (action.kind === "swapDatabase") return posixSwapDatabaseSnippet(indexes);

	return "";
}

function posixMarkerSnippet(indexes: { path: number; completed: number; failed: number }): string {
	return `if [ "$ok" = 1 ]; then printf "%s" "$${indexes.completed}" > "$${indexes.path}"; else printf "%s" "$${indexes.failed}" > "$${indexes.path}"; fi`;
}

function posixRelaunchSnippet(relaunch: PosixRelaunch, launchIndex: number): string {
	const execStart = `cd "$${launchIndex}" && exec ./start.sh`;
	if (relaunch.kind === "exec") return execStart;

	const userFlag = relaunch.scope === "user" ? " --user" : "";

	return `systemctl${userFlag} restart reelvault || { ${execStart}; }`;
}

/** A detached helper waits for this process to exit, runs the post-exit actions, records the marker and relaunches. */
function spawnPosixHelper(request: RestartScheduleRequest, runtime: CoordinatorRuntime, relaunch: PosixRelaunch): void {
	const actions = request.afterExit ?? [];
	const plan = planPosixArgs(request, runtime.pid);
	const snippets = actions.map((action, index) => posixSnippet(action, plan.actionIndexes[index])).filter((snippet) => snippet.length > 0);
	const parts = ['while kill -0 "$1" 2>/dev/null; do sleep 0.5; done'];
	if (plan.markerIndexes) {
		parts.push("ok=1", ...snippets.map((snippet) => `${snippet} || ok=0`), posixMarkerSnippet(plan.markerIndexes));
	} else {
		parts.push(...snippets);
	}
	parts.push(posixRelaunchSnippet(relaunch, plan.launchIndex));
	plan.args[1] = parts.join("; ");
	runtime.spawnDetached("sh", plan.args);
}

/** Runs `systemctl restart` and logs why it failed; the fallback timer alone never said (permissions, wrong scope, no bus). */
function requestSystemdRestart(scope: SystemdScope): void {
	let child: Bun.Subprocess<"ignore", "ignore", "pipe">;
	try {
		child = Bun.spawn(["systemctl", ...(scope === "user" ? ["--user"] : []), "restart", "reelvault"], {
			detached: true,
			stdio: ["ignore", "ignore", "pipe"],
		});
	} catch (error) {
		// No systemctl binary: the fallback timer still restarts the process.
		logger.warn("systemctl could not be started", { scope, error: String(error) });

		return;
	}

	detach(
		(async () => {
			try {
				const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
				if (exitCode !== 0) logger.warn("systemctl restart failed", { scope, exitCode, stderr: stderr.trim().slice(0, 500) });
			} catch (error) {
				logger.warn("systemctl result could not be read", { scope, error: String(error) });
			}
		})(),
	);
}

function scheduleSystemd(request: RestartScheduleRequest, scope: SystemdScope, runtime: CoordinatorRuntime): void {
	const needsHelper = (request.afterExit ?? []).some((action) => action.kind === "swapDatabase");
	if (!needsHelper) {
		// No deferred swap (the caller already swapped in-process): systemd owns the
		// stop/start pair — it sends SIGTERM, the normal shutdown path runs, and a
		// second in-process restart would race that signal and force-exit mid-shutdown.
		logger.info("Requesting systemd restart", { scope });
		requestSystemdRestart(scope);
		// A wrong scope or a failed daemon-reload leaves the process alive with
		// the new files swapped in. Restart ourselves when no shutdown follows.
		const fallback = setTimeout(() => {
			if (!runtime.isShutdownInProgress()) {
				logger.warn("Systemd restart did not reach the process; restarting in-process");
				runtime.requestRestart();
			}
		}, runtime.fallbackMs);
		fallback.unref();

		return;
	}

	// A deferred swap must land before the new process opens its files, so the
	// helper waits for exit, swaps, records the marker, then asks the unit to
	// restart (falling back to a direct launch only when systemctl fails).
	spawnPosixHelper(request, runtime, { kind: "systemd", scope });
	runtime.requestRestart();
}

function batchValue(value: string): string {
	return value.replaceAll("%", "%%");
}

function windowsScriptName(actions: readonly PostExitAction[]): "apply-update.cmd" | "database-restore.cmd" {
	for (const action of actions) {
		if (action.kind !== "swapDatabase") return "apply-update.cmd";
	}

	return "database-restore.cmd";
}

function windowsSwapApplicationDirsLines(action: SwapApplicationDirsAction, actionIndex: number): string[] {
	// The previous cycle's marker goes first: if the script stops midway, no marker describes
	// the partly swapped trees. SWAP_OK flips to 0 on the first failed move and gates the new
	// marker plus the pending/discard cleanup. Every move is reachable only after the previous
	// one succeeded: `move` into an existing directory nests the source inside it, so a failed
	// live->previous step must never fall through to pending->live. The superseded backup moves
	// to the discard area instead of being deleted up front, so a failure keeps it until a later
	// successful swap cleans discard.
	const lines = [
		`if exist "%ROOT%\\${action.previousDir}\\${action.markerName}" del "%ROOT%\\${action.previousDir}\\${action.markerName}"`,
		`if not exist "%ROOT%\\${action.previousDir}" mkdir "%ROOT%\\${action.previousDir}"`,
		'set "SWAP_OK=1"',
	];
	for (const [dirIndex, name] of action.dirNames.entries()) {
		const label = `${actionIndex}_${dirIndex}`;
		const pendingTree = `%ROOT%\\${action.pendingDir}\\${action.pendingSubdir}\\${name}`;
		const previousTree = `%ROOT%\\${action.previousDir}\\${name}`;
		const liveTree = `%ROOT%\\${name}`;
		const discardedTree = `%ROOT%\\${action.discardDir}\\${name}`;
		// Only a name the pending release carries displaces the live tree (and its superseded backup): a name
		// the archive never carries — `bin/` — stays live, exactly as the POSIX swap leaves it.
		lines.push(
			`if not exist "${pendingTree}" goto swap_next_${label}`,
			`if exist "${previousTree}" goto swap_keep_${label}`,
			`goto swap_move_live_${label}`,
			`:swap_keep_${label}`,
			`if exist "${discardedTree}" del /f /q "${discardedTree}"`,
			`if exist "${discardedTree}" rmdir /s /q "${discardedTree}"`,
			`if exist "${discardedTree}" goto swap_fail_${actionIndex}`,
			`if not exist "%ROOT%\\${action.discardDir}" mkdir "%ROOT%\\${action.discardDir}"`,
			`if not exist "%ROOT%\\${action.discardDir}" goto swap_fail_${actionIndex}`,
			`move "${previousTree}" "${discardedTree}" >NUL`,
			`if errorlevel 1 goto swap_fail_${actionIndex}`,
			`:swap_move_live_${label}`,
			`if not exist "${liveTree}" goto swap_move_pending_${label}`,
			`move "${liveTree}" "${previousTree}" >NUL`,
			`if errorlevel 1 goto swap_fail_${actionIndex}`,
			`:swap_move_pending_${label}`,
			`move "${pendingTree}" "${liveTree}" >NUL`,
			`if errorlevel 1 goto swap_fail_${actionIndex}`,
			`:swap_next_${label}`,
		);
	}
	// The marker lands only after every move succeeded, and only when a pending tree was here
	// to move: the pending directory itself is removed by the next line, so its presence still tells.
	lines.push(
		`goto swap_end_${actionIndex}`,
		`:swap_fail_${actionIndex}`,
		'set "SWAP_OK=0"',
		`:swap_end_${actionIndex}`,
		`if "%SWAP_OK%"=="1" if exist "%ROOT%\\${action.pendingDir}" echo ${batchValue(action.markerContent)}>"%ROOT%\\${action.previousDir}\\${action.markerName}"`,
		`if "%SWAP_OK%"=="1" if exist "%ROOT%\\${action.pendingDir}" rmdir /s /q "%ROOT%\\${action.pendingDir}"`,
		`if "%SWAP_OK%"=="1" if exist "%ROOT%\\${action.discardDir}" rmdir /s /q "%ROOT%\\${action.discardDir}"`,
	);

	return lines;
}

function windowsSwapBackApplicationDirsLines(action: SwapBackApplicationDirsAction, actionIndex: number): string[] {
	// ROLLBACK_OK flips to 0 on any failed move: the marker and the displaced live trees in the
	// discard area are removed only after every directory was restored, so a retry can still
	// use the backup and the rollback point survives a partial failure. Each restore runs only
	// after the displaced live tree moved into discard, and the script stops at the first failure
	// (a failed retry never reports success over a mixed tree).
	const lines = [
		`if exist "%ROOT%\\${action.discardDir}" rmdir /s /q "%ROOT%\\${action.discardDir}"`,
		`if exist "%ROOT%\\${action.discardDir}" goto rollback_setup_failed_${actionIndex}`,
		`mkdir "%ROOT%\\${action.discardDir}"`,
		`if not exist "%ROOT%\\${action.discardDir}" goto rollback_setup_failed_${actionIndex}`,
		'set "ROLLBACK_OK=1"',
		`goto rollback_dirs_${actionIndex}`,
		`:rollback_setup_failed_${actionIndex}`,
		'set "ROLLBACK_OK=0"',
		`goto rollback_end_${actionIndex}`,
		`:rollback_dirs_${actionIndex}`,
	];
	for (const [dirIndex, name] of action.dirNames.entries()) {
		const label = `${actionIndex}_${dirIndex}`;
		const previousTree = `%ROOT%\\${action.previousDir}\\${name}`;
		const liveTree = `%ROOT%\\${name}`;
		lines.push(
			`if not exist "${previousTree}" goto rollback_next_${label}`,
			`if not exist "${liveTree}" goto rollback_restore_${label}`,
			`move "${liveTree}" "%ROOT%\\${action.discardDir}\\${name}" >NUL`,
			`if errorlevel 1 goto rollback_fail_${actionIndex}`,
			`:rollback_restore_${label}`,
			`move "${previousTree}" "${liveTree}" >NUL`,
			`if errorlevel 1 goto rollback_fail_${actionIndex}`,
			`:rollback_next_${label}`,
		);
	}
	lines.push(
		`goto rollback_end_${actionIndex}`,
		`:rollback_fail_${actionIndex}`,
		'set "ROLLBACK_OK=0"',
		`:rollback_end_${actionIndex}`,
		`if "%ROLLBACK_OK%"=="1" if exist "%ROOT%\\${action.previousDir}\\${action.markerName}" del "%ROOT%\\${action.previousDir}\\${action.markerName}"`,
		`if "%ROLLBACK_OK%"=="1" if exist "%ROOT%\\${action.discardDir}" rmdir /s /q "%ROOT%\\${action.discardDir}"`,
	);

	return lines;
}

function windowsSwapDatabaseLines(index: number, hasMarker: boolean): string[] {
	const stagedVar = `STAGED_${index}`;
	const targetVar = `TARGET_${index}`;
	const tempVar = `%${targetVar}%.restore-copy`;
	const lines = [
		`move /y "%${stagedVar}%" "%${targetVar}%" >NUL 2>&1`,
		`if not errorlevel 1 goto db_swap_ok_${index}`,
		`if exist "${tempVar}" del "${tempVar}"`,
		`copy /y "%${stagedVar}%" "${tempVar}" >NUL`,
		`if errorlevel 1 goto db_swap_fail_${index}`,
		`move /y "${tempVar}" "%${targetVar}%" >NUL 2>&1`,
		`if errorlevel 1 goto db_swap_fail_${index}`,
		`goto db_swap_ok_${index}`,
		`:db_swap_fail_${index}`,
		`if exist "${tempVar}" del "${tempVar}"`,
	];
	if (hasMarker) lines.push('copy /y "%FAILED_FILE%" "%MARKER%" >NUL');
	lines.push(
		`goto db_swap_done_${index}`,
		`:db_swap_ok_${index}`,
		`if exist "%${stagedVar}%" del "%${stagedVar}%"`,
		`if exist "%${targetVar}%-wal" del "%${targetVar}%-wal"`,
		`if exist "%${targetVar}%-wal" goto db_swap_fail_${index}`,
		`if exist "%${targetVar}%-shm" del "%${targetVar}%-shm"`,
		`if exist "%${targetVar}%-shm" goto db_swap_fail_${index}`,
	);
	if (hasMarker) lines.push('copy /y "%COMPLETED_FILE%" "%MARKER%" >NUL', `if errorlevel 1 goto db_swap_fail_${index}`);
	lines.push(`:db_swap_done_${index}`);

	return lines;
}

function windowsActionLines(action: PostExitAction, index: number, hasMarker: boolean): string[] {
	if (action.kind === "swapDatabase") return windowsSwapDatabaseLines(index, hasMarker);
	if (action.kind === "swapBackApplicationDirs") return windowsSwapBackApplicationDirsLines(action, index);

	return windowsSwapApplicationDirsLines(action, index);
}

/**
 * Builds the batch script that waits for this process to exit, runs the post-exit
 * actions (the application-directory swap, the database swap and the marker copy)
 * and relaunches via `start.bat`. Spawned detached, it outlives the shutting-down server.
 */
function buildWindowsScript(request: RestartScheduleRequest, pid: number): string {
	const actions = request.afterExit ?? [];
	const launchDir = request.launchDir ?? process.cwd();
	const lines = ["@echo off", 'set "ROOT=%~dp0"', `set "LAUNCH_DIR=${batchValue(launchDir)}"`];
	for (const [index, action] of actions.entries()) {
		if (action.kind === "swapDatabase") {
			lines.push(`set "STAGED_${index}=${batchValue(action.stagedPath)}"`, `set "TARGET_${index}=${batchValue(action.targetPath)}"`);
		}
	}
	if (request.marker) {
		lines.push(
			`set "MARKER=${batchValue(request.marker.path)}"`,
			`set "COMPLETED_FILE=${batchValue(`${request.marker.path}.completed`)}"`,
			`set "FAILED_FILE=${batchValue(`${request.marker.path}.failed`)}"`,
		);
	}
	lines.push(
		":wait",
		`tasklist /FI "PID eq ${pid}" 2>NUL | find "${pid}" >NUL`,
		"if not errorlevel 1 ( timeout /t 1 /nobreak >NUL & goto wait )",
	);
	for (const [index, action] of actions.entries()) {
		lines.push(...windowsActionLines(action, index, request.marker !== undefined));
	}
	if (request.marker) {
		lines.push('if exist "%COMPLETED_FILE%" del "%COMPLETED_FILE%"', 'if exist "%FAILED_FILE%" del "%FAILED_FILE%"');
	}
	lines.push(String.raw`start "" "%LAUNCH_DIR%\start.bat"`, 'del "%~f0"');

	return lines.join("\r\n");
}

function scheduleWindows(request: RestartScheduleRequest, runtime: CoordinatorRuntime): void {
	const launchDir = request.launchDir ?? process.cwd();
	if (request.marker) {
		// The script copies a payload over the marker, so the JSON never passes through batch quoting.
		runtime.writeFile(`${request.marker.path}.completed`, request.marker.completedContent);
		runtime.writeFile(`${request.marker.path}.failed`, request.marker.failedContent);
	}
	const scriptPath = join(launchDir, windowsScriptName(request.afterExit ?? []));
	runtime.writeFile(scriptPath, buildWindowsScript(request, runtime.pid));
	runtime.spawnDetached("cmd", ["/c", "start", "", scriptPath]);
	runtime.requestRestart();
}

export function createRestartCoordinator(dependencies: RestartCoordinatorDependencies = {}): RestartCoordinator {
	const runtime = resolveRuntime(dependencies);

	return {
		scheduleRestart(request: RestartScheduleRequest): void {
			const detection: RestartDetection = {
				platform: runtime.platform,
				systemdScope: runtime.platform === "win32" ? null : runtime.systemdScope(),
				underSystemd: runtime.underSystemd(),
			};
			const strategy = resolveRestartStrategy(detection);
			switch (strategy) {
				case "windows":
					scheduleWindows(request, runtime);

					return;
				case "systemd":
					// The resolver only returns systemd for a non-null scope.
					if (detection.systemdScope !== null) scheduleSystemd(request, detection.systemdScope, runtime);

					return;
				case "standalone":
					spawnPosixHelper(request, runtime, { kind: "exec" });
					runtime.requestRestart();
			}
		},
	};
}

export const restartCoordinator: RestartCoordinator = createRestartCoordinator();
