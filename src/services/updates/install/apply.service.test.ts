import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { applyServerUpdate, swapStagedServerRelease } from "./apply.service";
import type { UpdateInstallState } from "./update-install.types";

const tempDirs: string[] = [];
const realPlatform = process.platform;

afterEach(() => {
	// The platform stub is process-wide; every other file in the run must see the real one again.
	Object.defineProperty(process, "platform", { value: realPlatform });
	for (const dir of tempDirs.splice(0)) removeTreeSync(dir);
});

/** An install root whose live server layout carries the given version; the rest of the state stays inert. */
function installState(root: string): UpdateInstallState {
	return {
		logger: createLogger("ApplyServiceTest"),
		restartScheduler: { scheduleRestart: () => undefined, scheduleRollbackRestart: () => undefined },
		archiveFetcher: undefined,
		countActiveStreams: () => 0,
		root,
		installType: "archive",
		flavor: "full",
		job: null,
		cancelController: null,
		lastServerError: null,
		lastWebError: null,
	};
}

test("on Windows, committing a staged server release leaves the previous cycle's rollback marker describing its backed-up trees", async () => {
	Object.defineProperty(process, "platform", { value: "win32" });
	const root = mkdtempSync(join(tmpdir(), "rv-apply-windows-"));
	tempDirs.push(root);
	mkdirSync(join(root, "server"), { recursive: true });
	writeFileSync(join(root, "server", "package.json"), JSON.stringify({ version: "2.0.0" }));
	// The rollback point of the cycle before: marker "1.0.0" over the backed-up server tree.
	mkdirSync(join(root, ".previous", "server"), { recursive: true });
	writeFileSync(join(root, ".previous", "SERVER_VERSION"), "1.0.0");
	writeFileSync(join(root, ".previous", "server", "package.json"), JSON.stringify({ version: "1.0.0" }));

	const swapped = await swapStagedServerRelease(installState(root), join(root, ".update-pending", "ReelVault"));

	expect(swapped).toBe(false);
	// The post-exit script writes the marker together with the swap; in-process staging must not
	// rewrite it to the live version, or a failure before the script would point a rollback at
	// trees from the older cycle.
	expect(readFileSync(join(root, ".previous", "SERVER_VERSION"), "utf8")).toBe("1.0.0");
	expect(JSON.parse(readFileSync(join(root, ".previous", "server", "package.json"), "utf8")).version).toBe("1.0.0");
	expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe("2.0.0");
});

test("on Windows, a restart scheduling failure after staging leaves the previous cycle's rollback marker describing its backed-up trees", async () => {
	Object.defineProperty(process, "platform", { value: "win32" });
	const root = mkdtempSync(join(tmpdir(), "rv-apply-windows-failure-"));
	tempDirs.push(root);
	mkdirSync(join(root, "server"), { recursive: true });
	writeFileSync(join(root, "server", "package.json"), JSON.stringify({ version: "2.0.0" }));
	// The rollback point of the cycle before: marker "1.0.0" over the backed-up server tree.
	mkdirSync(join(root, ".previous", "server"), { recursive: true });
	writeFileSync(join(root, ".previous", "SERVER_VERSION"), "1.0.0");
	writeFileSync(join(root, ".previous", "server", "package.json"), JSON.stringify({ version: "1.0.0" }));

	// A release archive with the classic ReelVault/ layout minus web/, like the pipeline fixture.
	const stagingParent = mkdtempSync(join(tmpdir(), "rv-apply-windows-archive-"));
	tempDirs.push(stagingParent);
	mkdirSync(join(stagingParent, "ReelVault", "server"), { recursive: true });
	writeFileSync(join(stagingParent, "ReelVault", "server", "package.json"), JSON.stringify({ version: "3.0.0" }));
	const archivePath = join(root, "release.tar.gz");
	Bun.spawnSync(["tar", "-czf", archivePath, "-C", stagingParent, "ReelVault"]);

	const schedulerError = new Error("scheduler unavailable");
	const state: UpdateInstallState = {
		...installState(root),
		restartScheduler: {
			scheduleRestart: () => {
				throw schedulerError;
			},
			scheduleRollbackRestart: () => undefined,
		},
	};

	await expect(applyServerUpdate(state, archivePath, "3.0.0")).rejects.toBe(schedulerError);

	// The swap never ran, so the marker must still name the trees a rollback would actually restore.
	expect(readFileSync(join(root, ".previous", "SERVER_VERSION"), "utf8")).toBe("1.0.0");
	expect(JSON.parse(readFileSync(join(root, ".previous", "server", "package.json"), "utf8")).version).toBe("1.0.0");
	expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe("2.0.0");
});
