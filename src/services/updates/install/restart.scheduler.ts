import {
	DISCARD_DIR,
	LAUNCHER_FILE_NAMES,
	PENDING_DIR,
	PREVIOUS_DIR,
	SERVER_DIR_NAMES,
	SERVER_VERSION_MARKER,
} from "@/services/updates/update-environment.utils";
import {
	type RestartCoordinator,
	restartCoordinator as sharedRestartCoordinator,
	swapApplicationDirs,
	swapBackApplicationDirs,
} from "@/system/restart-coordinator";

import type { RestartScheduler } from "./update-install.types";

/**
 * The update install's restart registration: the post-exit directory swap is
 * rendered by the shared restart coordinator (Windows batch script; POSIX
 * callers have already swapped in-process before scheduling).
 */
export function defaultRestartScheduler(coordinator: RestartCoordinator = sharedRestartCoordinator): RestartScheduler {
	return {
		scheduleRestart(root: string, replacedVersion: string): void {
			coordinator.scheduleRestart({
				launchDir: root,
				afterExit: [
					swapApplicationDirs({
						root,
						dirNames: [...SERVER_DIR_NAMES, ...LAUNCHER_FILE_NAMES],
						previousDir: PREVIOUS_DIR,
						pendingDir: PENDING_DIR,
						pendingSubdir: "ReelVault",
						discardDir: DISCARD_DIR,
						markerName: SERVER_VERSION_MARKER,
						markerContent: replacedVersion,
					}),
				],
			});
		},
		scheduleRollbackRestart(root: string): void {
			coordinator.scheduleRestart({
				launchDir: root,
				afterExit: [
					swapBackApplicationDirs({
						root,
						dirNames: [...SERVER_DIR_NAMES, ...LAUNCHER_FILE_NAMES],
						previousDir: PREVIOUS_DIR,
						discardDir: DISCARD_DIR,
						markerName: SERVER_VERSION_MARKER,
					}),
				],
			});
		},
	};
}
