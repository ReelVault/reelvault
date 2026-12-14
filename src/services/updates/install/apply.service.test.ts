import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { swapStagedServerRelease } from "./apply.service";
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

test("on Windows, committing a staged server release records the replaced version marker and swaps nothing yet", async () => {
	Object.defineProperty(process, "platform", { value: "win32" });
	const root = mkdtempSync(join(tmpdir(), "rv-apply-windows-"));
	tempDirs.push(root);
	mkdirSync(join(root, "server"), { recursive: true });
	writeFileSync(join(root, "server", "package.json"), JSON.stringify({ version: "1.0.0" }));

	const swapped = await swapStagedServerRelease(installState(root), join(root, ".update-pending", "ReelVault"));

	expect(swapped).toBe(false);
	expect(readFileSync(join(root, ".previous", "SERVER_VERSION"), "utf8")).toBe("1.0.0");
	expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe("1.0.0");
});
