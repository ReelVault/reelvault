import { afterAll, afterEach, describe, expect, test } from "bun:test";
import type { UpdateJob } from "@/services/updates/install/update-install.types";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { type UpdateCheckState, updateCheckService } from "./update-check.service";
import type { UpdateInstallType } from "./update-environment.utils";
import { updateInstallService } from "./update-install.service";
import { buildUpdateStatus } from "./update-status.service";

// The web UI's version and contract come from the host's web dist, and the server contract is a constant: pin all of them
// so the composed status is independent of the machine and the expectations below are literal.
let installedContract: string | null = "1.4.0";
mockModuleWithRealExports("@/config/server/web-dist.utils", {
	resolveWebVersion: () => "5.5.5",
	resolveWebApiContractVersion: () => installedContract,
});
mockModuleWithRealExports("@/config/version.constants", { API_CONTRACT_VERSION: "1.4.0" });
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
	installedContract = "1.4.0";
});
afterAll(() => {
	restoreModuleMocks();
});

async function composeWith(installType: UpdateInstallType, job: UpdateJob | null = null) {
	stubs.push(
		stubMethod(updateCheckService, "checkLatest", () => Promise.resolve()),
		stubMethod(updateCheckService, "getState", () => state),
		stubMethod(updateInstallService, "getInstallType", () => installType),
		stubMethod(updateInstallService, "getFlavor", () => "full"),
		stubMethod(updateInstallService, "isRollbackAvailable", (target: string) => target === "server"),
		stubMethod(updateInstallService, "getLastError", (target: string) => (target === "server" ? "update.install_failed" : null)),
		stubMethod(updateInstallService, "getJob", () => job),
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

describe("contract compatibility in the status", () => {
	test("reports matching when the installed web UI speaks the server's contract", async () => {
		installedContract = "1.4.0";

		expect(await composeWith("archive")).toMatchObject({ contractCompatibility: "matching" });
	});

	test("reports server_newer when the installed web UI speaks an older contract", async () => {
		installedContract = "1.3.0";

		expect(await composeWith("archive")).toMatchObject({ contractCompatibility: "server_newer" });
	});

	test("reports web_newer when the installed web UI speaks a newer contract", async () => {
		installedContract = "1.5.0";

		expect(await composeWith("archive")).toMatchObject({ contractCompatibility: "web_newer" });
	});

	test("leaves contractCompatibility out when the installed web UI's contract is unknown", async () => {
		installedContract = null;

		expect(await composeWith("archive")).not.toHaveProperty("contractCompatibility");
	});

	test("reports updating while a combined install replaces both components, whatever the contracts", async () => {
		installedContract = "1.3.0";
		const job: UpdateJob = {
			target: "server",
			state: "swapping",
			progressPercent: 92,
			message: null,
			startedAt: "2026-01-02T03:04:05.000Z",
			targetVersion: "1.4.1",
			operationId: "op-combined",
			action: "update-install-all",
		};

		expect(await composeWith("archive", job)).toMatchObject({ contractCompatibility: "updating" });
	});
});
