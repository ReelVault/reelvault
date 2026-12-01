import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdminUpdateRelease } from "@reelvault/sdk/common";
import { SERVER_VERSION } from "@/config/version.constants";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { type UpdateCheckState, updateCheckService } from "../update-check.service";
import { PREVIOUS_DIR } from "../update-environment.utils";
import { updateHistoryService } from "../update-history.service";
import { UpdateInstallService } from "../update-install.service";
import { releaseAssetName } from "../update-release.utils";
import type { RestartScheduler } from "./shared.types";
import type { UpdateActionPlan } from "./update-preview.service";

const db = useTestDatabase();
const NEW_VERSION = "99.0.0";
const RESTORED_VERSION = "0.9.0";
const assetName = releaseAssetName("server", NEW_VERSION);
const EXPECTED_INSTALL_PLAN: UpdateActionPlan = {
	action: "update-install",
	target: "server",
	installType: "archive",
	fromVersion: SERVER_VERSION,
	targetVersion: NEW_VERSION,
	assetName,
	assetSize: 2048,
	checksum: null,
	force: false,
	activeStreams: 0,
};
const EXPECTED_ROLLBACK_PLAN: UpdateActionPlan = {
	action: "update-rollback",
	target: "server",
	installType: "archive",
	fromVersion: SERVER_VERSION,
	targetVersion: RESTORED_VERSION,
	assetName: null,
	assetSize: null,
	checksum: null,
	force: false,
	activeStreams: 0,
};
const tempDirs: string[] = [];
const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function emptyRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "rv-preview-root-"));
	tempDirs.push(root);

	return root;
}

function scheduler(): RestartScheduler & { calls: string[] } {
	const calls: string[] = [];

	return { calls, scheduleRestart: () => calls.push("restart") };
}

function release(): AdminUpdateRelease {
	return {
		version: NEW_VERSION,
		name: `ReelVault Server ${NEW_VERSION}`,
		url: "",
		publishedAt: null,
		notes: null,
		minServerVersion: null,
		assets: [{ name: assetName, url: "http://127.0.0.1:1/archive", size: 2048 }],
	};
}

function stubRelease(serverLatest: AdminUpdateRelease): void {
	const state: UpdateCheckState = {
		serverLatest,
		webLatest: null,
		serverUpdateAvailable: true,
		webRequiresServerUpdate: false,
		webUpdateAvailable: false,
		lastCheckedAt: null,
		serverLastError: null,
		webLastError: null,
	};
	stubs.push(
		stubMethod(updateCheckService, "checkLatest", () => Promise.resolve()),
		stubMethod(updateCheckService, "getState", () => state),
	);
}

async function historyRows() {
	return (await updateHistoryService.list({ page: 1, limit: 50 })).data;
}

describe("update install preview", () => {
	test("describes the release and leaves no job, history row or restart behind", async () => {
		await insertUsers(db.client(), { id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
		stubRelease(release());
		const restart = scheduler();
		const service = new UpdateInstallService({
			root: emptyRoot(),
			installType: "archive",
			restartScheduler: restart,
			countActiveStreams: () => 0,
		});

		const { plan, fingerprint } = await service.previewInstall("server");

		expect(plan).toEqual(EXPECTED_INSTALL_PLAN);
		expect(fingerprint).toBe(JSON.stringify(EXPECTED_INSTALL_PLAN));
		expect(service.getJob()).toBeNull();
		expect(await historyRows()).toEqual([]);
		expect(restart.calls).toEqual([]);
	});

	test("refuses a preview a stream restart would interrupt", async () => {
		stubRelease(release());
		const service = new UpdateInstallService({
			root: emptyRoot(),
			installType: "archive",
			restartScheduler: scheduler(),
			countActiveStreams: () => 3,
		});

		await expect(service.previewInstall("server")).rejects.toMatchObject({
			code: "update.blocked_active_streams",
			params: { activeStreams: 3 },
		});
		expect(service.getJob()).toBeNull();
	});
});

describe("update rollback preview", () => {
	test("describes the previous version without swapping files or writing history", async () => {
		const root = emptyRoot();
		mkdirSync(join(root, PREVIOUS_DIR), { recursive: true });
		writeFileSync(join(root, PREVIOUS_DIR, "SERVER_VERSION"), RESTORED_VERSION);
		const restart = scheduler();
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: restart });

		const { plan, fingerprint } = await service.previewRollback("server");

		expect(plan).toEqual(EXPECTED_ROLLBACK_PLAN);
		expect(fingerprint).toBe(JSON.stringify(EXPECTED_ROLLBACK_PLAN));
		expect(service.getJob()).toBeNull();
		expect(await historyRows()).toEqual([]);
		expect(restart.calls).toEqual([]);
	});
});
