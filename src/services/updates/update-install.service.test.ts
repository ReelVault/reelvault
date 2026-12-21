import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AdminUpdateRelease } from "@reelvault/sdk/common";
import { sleep } from "bun";

import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { startInstall, startRollback } from "./install/actions.service";
import type { UpdateInstallState } from "./install/update-install.types";
import { updateCheckService } from "./update-check.service";
import { updateHistoryService } from "./update-history.service";
import { UpdateInstallService } from "./update-install.service";

// A dev checkout has no built web UI, so the installed web version is unknown. The test pins that
// host input instead of reading whatever the machine has built into the web distribution.
mockModuleWithRealExports("@/config/server/web-dist.utils", { resolveWebVersion: () => null });

// The race test reads the update run history rows back.
useTestDatabase();

function release(version: string): AdminUpdateRelease {
	return { version, name: `ReelVault ${version}`, url: "", publishedAt: null, notes: null, minServerVersion: null, assets: [] };
}

/** An install root that does not exist, so it holds no previous version and no web version marker. */
function emptyInstallRoot(): string {
	return join(tmpdir(), `rv-update-empty-${crypto.randomUUID()}`);
}

const stubs: Array<{ restore(): void }> = [];
afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

afterAll(() => {
	restoreModuleMocks();
});

describe("updateInstallService concurrent starts", () => {
	test("refuses a second install that starts while the first is still checking for a release", async () => {
		let openGate: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		stubs.push(stubMethod(updateCheckService, "checkLatest", () => gate));
		stubs.push(stubMethod(updateCheckService, "getState", () => ({ serverLatest: null, webLatest: release("0.2.0") })));
		const service = new UpdateInstallService({
			installType: "archive",
			root: emptyInstallRoot(),
			restartScheduler: { scheduleRestart: () => undefined, scheduleRollbackRestart: () => undefined },
		});

		const first = service.startInstall("web");
		const second = service.startInstall("web");
		openGate();
		const [firstOutcome, secondOutcome] = await Promise.allSettled([first, second]);

		expect(firstOutcome).toMatchObject({ status: "rejected", reason: { category: "validation", code: "update.up_to_date" } });
		expect(secondOutcome).toMatchObject({ status: "rejected", reason: { category: "conflict", code: "update.install_already_running" } });
	});

	test("a start whose release check fails leaves the install free for the next start", async () => {
		stubs.push(stubMethod(updateCheckService, "checkLatest", () => Promise.resolve()));
		stubs.push(stubMethod(updateCheckService, "getState", () => ({ serverLatest: null, webLatest: release("0.2.0") })));
		const service = new UpdateInstallService({
			installType: "archive",
			root: emptyInstallRoot(),
			restartScheduler: { scheduleRestart: () => undefined, scheduleRollbackRestart: () => undefined },
		});

		await expect(service.startInstall("web")).rejects.toMatchObject({ category: "validation", code: "update.up_to_date" });
		await expect(service.startInstall("web")).rejects.toMatchObject({ category: "validation", code: "update.up_to_date" });
	});
});

describe("updateInstallService preflight", () => {
	test("refuses to install on a non-archive install type", async () => {
		for (const installType of ["docker", "dev"] as const) {
			const service = new UpdateInstallService({
				installType,
				restartScheduler: { scheduleRestart: () => undefined, scheduleRollbackRestart: () => undefined },
			});
			await expect(service.startInstall("server")).rejects.toHaveProperty("code", "update.install_unsupported_install_type");
			await expect(service.startInstall("web")).rejects.toHaveProperty("code", "update.install_unsupported_install_type");
		}
	});

	test("refuses a web install without a known web version (dev checkout)", async () => {
		stubs.push(stubMethod(updateCheckService, "checkLatest", () => Promise.resolve()));
		stubs.push(stubMethod(updateCheckService, "getState", () => ({ serverLatest: null, webLatest: release("0.2.0") })));
		const service = new UpdateInstallService({
			installType: "archive",
			root: emptyInstallRoot(),
			restartScheduler: { scheduleRestart: () => undefined, scheduleRollbackRestart: () => undefined },
		});

		await expect(service.startInstall("web")).rejects.toHaveProperty("code", "update.up_to_date");
	});

	test("refuses rollback when no previous version exists", async () => {
		const service = new UpdateInstallService({
			installType: "archive",
			root: emptyInstallRoot(),
			restartScheduler: { scheduleRestart: () => undefined, scheduleRollbackRestart: () => undefined },
		});

		await expect(service.startRollback("server")).rejects.toMatchObject({
			category: "validation",
			code: "update.no_previous_version",
		});
		expect(service.isRollbackAvailable("server")).toBe(false);
		expect(service.isRollbackAvailable("web")).toBe(false);
	});

	test("a check that finds no release leaves no job behind", async () => {
		stubs.push(stubMethod(updateCheckService, "checkLatest", () => Promise.resolve()));
		stubs.push(stubMethod(updateCheckService, "getState", () => ({ serverLatest: null, webLatest: null })));
		const service = new UpdateInstallService({
			installType: "archive",
			root: emptyInstallRoot(),
			restartScheduler: { scheduleRestart: () => undefined, scheduleRollbackRestart: () => undefined },
		});

		await expect(service.startInstall("server")).rejects.toHaveProperty("code", "update.no_release_info");
		expect(service.getJob()).toBeNull();
	});
});

describe("install starts and the boot cleanup", () => {
	test("an install start waits for the stale-scratch cleanup that is still running", async () => {
		stubs.push(stubMethod(updateCheckService, "checkLatest", () => Promise.resolve()));
		stubs.push(stubMethod(updateCheckService, "getState", () => ({ serverLatest: null, webLatest: release("0.2.0") })));
		const cleanup = Promise.withResolvers<void>();
		const state: UpdateInstallState = {
			logger: createLogger("update-install-service-test"),
			restartScheduler: { scheduleRestart: () => undefined, scheduleRollbackRestart: () => undefined },
			archiveFetcher: undefined,
			countActiveStreams: () => 0,
			root: emptyInstallRoot(),
			installType: "archive",
			flavor: "default",
			job: null,
			cancelController: null,
			lastServerError: null,
			lastWebError: null,
			staleCleanup: cleanup.promise,
		};
		const order: string[] = [];
		const cleanupOrder = cleanup.promise.then(() => order.push("cleanup"));
		const start = startInstall(state, "web", null, {}).catch(() => order.push("start"));

		// The start is held behind the cleanup: nothing settles while the cleanup is open.
		await sleep(0);
		expect(order).toEqual([]);
		cleanup.resolve();
		await start;
		await cleanupOrder;
		expect(order).toEqual(["cleanup", "start"]);
	});

	test("a rollback start waits for the stale-scratch cleanup that is still running", async () => {
		const cleanup = Promise.withResolvers<void>();
		const root = mkdtempSync(join(tmpdir(), "rv-update-rollback-"));
		// A rollback point that passes the presence check, then fails while its marker is read: the
		// failure is after the cleanup await, so it shows whether the start waited.
		mkdirSync(join(root, ".previous", "WEB_VERSION"), { recursive: true });
		mkdirSync(join(root, ".previous", "web"), { recursive: true });
		const state: UpdateInstallState = {
			logger: createLogger("update-install-service-test"),
			restartScheduler: { scheduleRestart: () => undefined, scheduleRollbackRestart: () => undefined },
			archiveFetcher: undefined,
			countActiveStreams: () => 0,
			root,
			installType: "archive",
			flavor: "default",
			job: null,
			cancelController: null,
			lastServerError: null,
			lastWebError: null,
			staleCleanup: cleanup.promise,
		};
		const order: string[] = [];
		const cleanupOrder = cleanup.promise.then(() => order.push("cleanup"));
		const rollback = startRollback(state, "web", null, {}).catch(() => order.push("start"));

		await sleep(0);
		expect(order).toEqual([]);
		cleanup.resolve();
		await rollback;
		await cleanupOrder;
		expect(order).toEqual(["cleanup", "start"]);
	});

	test("a rollback and an install starting in the same cleanup window do not both run", async () => {
		const cleanup = Promise.withResolvers<void>();
		const root = mkdtempSync(join(tmpdir(), "rv-update-race-"));
		mkdirSync(join(root, "web"), { recursive: true });
		writeFileSync(join(root, "web", "index.html"), "<html>v0.1.0</html>");
		writeFileSync(join(root, "web", "version.json"), JSON.stringify({ version: "0.1.0" }));
		mkdirSync(join(root, ".previous", "web"), { recursive: true });
		writeFileSync(join(root, ".previous", "web", "index.html"), "<html>v0.0.9</html>");
		writeFileSync(join(root, ".previous", "WEB_VERSION"), "0.0.9");
		stubs.push(stubMethod(updateCheckService, "checkLatest", () => Promise.resolve()));
		stubs.push(stubMethod(updateCheckService, "getState", () => ({ serverLatest: null, webLatest: release("0.2.0") })));
		const state: UpdateInstallState = {
			logger: createLogger("update-install-service-test"),
			restartScheduler: { scheduleRestart: () => undefined, scheduleRollbackRestart: () => undefined },
			archiveFetcher: undefined,
			countActiveStreams: () => 0,
			root,
			installType: "archive",
			flavor: "default",
			job: null,
			cancelController: null,
			lastServerError: null,
			lastWebError: null,
			staleCleanup: cleanup.promise,
		};

		// The rollback starts first and waits on the cleanup; the install arrives in that window.
		const rollback = startRollback(state, "web", null, {});
		const install = startInstall(state, "web", null, {}).then(
			() => "started",
			(error: unknown) => (error instanceof DomainError ? error.code : "unexpected"),
		);
		cleanup.resolve();

		const installOutcome = await install;
		await expect(rollback).resolves.toMatchObject({ started: true, target: "web" });
		await waitFor(async () => (await historyRows()).some((row) => row.action === "rollback" && row.status === "succeeded"));
		const rows = await historyRows();

		// One flow claimed the start: the install is refused and writes no run of its own.
		expect(installOutcome).toBe("update.install_already_running");
		expect(rows).toEqual([expect.objectContaining({ action: "rollback", status: "succeeded" })]);
	});
});

async function historyRows() {
	return (await updateHistoryService.list({ page: 1, limit: 50 })).data;
}
