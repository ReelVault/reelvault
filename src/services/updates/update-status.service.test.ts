import { afterAll, afterEach, expect, test } from "bun:test";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { type UpdateCheckState, updateCheckService } from "./update-check.service";
import type { UpdateInstallType } from "./update-environment.utils";
import { updateInstallService } from "./update-install.service";
import { buildUpdateStatus } from "./update-status.service";

// Both inputs come from host probes: pin them so the composed status is independent of the machine.
mockModuleWithRealExports("@/config/server/web-dist.utils", { resolveWebVersion: () => "5.5.5" });
mockModuleWithRealExports("@/services/updates/update-environment.utils", {
	describeUpdateEnvironment: () => ({ container: null, rootless: false, systemd: null }),
});

const state: UpdateCheckState = {
	serverLatest: null,
	webLatest: null,
	serverUpdateAvailable: false,
	webRequiresServerUpdate: false,
	webUpdateAvailable: false,
	lastCheckedAt: "2026-01-02T03:04:05.000Z",
	serverLastError: "update.check_state_failed",
	webLastError: "update.web_state_failed",
};

const stubs: Array<{ restore(): void }> = [];
afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});
afterAll(() => {
	restoreModuleMocks();
});

async function composeWith(installType: UpdateInstallType) {
	stubs.push(
		stubMethod(updateCheckService, "checkLatest", () => Promise.resolve()),
		stubMethod(updateCheckService, "getState", () => state),
		stubMethod(updateInstallService, "getInstallType", () => installType),
		stubMethod(updateInstallService, "getFlavor", () => "full"),
		stubMethod(updateInstallService, "isRollbackAvailable", (target: string) => target === "server"),
		stubMethod(updateInstallService, "getLastError", (target: string) => (target === "server" ? "update.install_failed" : null)),
		stubMethod(updateInstallService, "getJob", () => null),
	);

	return await buildUpdateStatus(false);
}

test("reports the detected flavor when the install is an archive", async () => {
	const status = await composeWith("archive");

	expect(status).toMatchObject({
		installType: "archive",
		flavor: "full",
		webVersion: "5.5.5",
		environment: { container: null, rootless: false, systemd: null },
		serverRollbackAvailable: true,
		webRollbackAvailable: false,
		serverLastErrorCode: "update.install_failed",
		webLastErrorCode: "update.web_state_failed",
		job: null,
	});
});

test("attaches update actions and refuses a restart while streams play", async () => {
	stubs.push(
		stubMethod(updateCheckService, "checkLatest", () => Promise.resolve()),
		stubMethod(updateCheckService, "getState", () => ({ ...state, serverUpdateAvailable: true, serverRollbackAvailable: true })),
		stubMethod(updateInstallService, "getInstallType", () => "archive"),
		stubMethod(updateInstallService, "getFlavor", () => "full"),
		stubMethod(updateInstallService, "isRollbackAvailable", () => true),
		stubMethod(updateInstallService, "getLastError", () => null),
		stubMethod(updateInstallService, "getJob", () => null),
		stubMethod(updateInstallService, "countActiveStreams", () => 1),
	);

	const status = await buildUpdateStatus(false, ["server.update"]);

	expect(status.actions?.install).toEqual({ allowed: false, reason: "update.active_streams" });
	expect(status.actions?.rollback).toEqual({ allowed: false, reason: "update.active_streams" });
});

test("hides the flavor when the install is not an archive", async () => {
	const status = await composeWith("docker");

	expect(status).toMatchObject({ installType: "docker", flavor: null, webVersion: "5.5.5" });
});
