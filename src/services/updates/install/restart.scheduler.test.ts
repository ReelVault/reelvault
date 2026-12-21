import { expect, test } from "bun:test";

import type { RestartScheduleRequest } from "@/system/restart-coordinator";

import { defaultRestartScheduler } from "./restart.scheduler";

test("hands the coordinator the directory swap for the install root", () => {
	const requests: RestartScheduleRequest[] = [];
	const scheduler = defaultRestartScheduler({
		scheduleRestart: (request) => {
			requests.push(request);
		},
	});

	scheduler.scheduleRestart("/opt/ReelVault", "1.0.0");

	expect(requests).toEqual([
		{
			launchDir: "/opt/ReelVault",
			afterExit: [
				{
					kind: "swapApplicationDirs",
					root: "/opt/ReelVault",
					dirNames: ["server", "bun", "bin", "start.sh", "start.bat"],
					previousDir: ".previous",
					pendingDir: ".update-pending",
					pendingSubdir: "ReelVault",
					discardDir: ".update-discard",
					markerName: "SERVER_VERSION",
					markerContent: "1.0.0",
				},
			],
		},
	]);
});

test("hands the coordinator the swap-back for a server rollback of the install root", () => {
	const requests: RestartScheduleRequest[] = [];
	const scheduler = defaultRestartScheduler({
		scheduleRestart: (request) => {
			requests.push(request);
		},
	});

	scheduler.scheduleRollbackRestart("/opt/ReelVault");

	expect(requests).toEqual([
		{
			launchDir: "/opt/ReelVault",
			afterExit: [
				{
					kind: "swapBackApplicationDirs",
					root: "/opt/ReelVault",
					dirNames: ["server", "bun", "bin", "start.sh", "start.bat"],
					previousDir: ".previous",
					discardDir: ".update-discard",
					markerName: "SERVER_VERSION",
				},
			],
		},
	]);
});
