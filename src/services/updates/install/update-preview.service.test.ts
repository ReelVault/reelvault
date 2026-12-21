import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AdminUpdateRelease } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { SERVER_VERSION } from "@/config/version.constants";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { updateCheckService, type UpdateCheckState } from "../update-check.service";
import { PREVIOUS_DIR } from "../update-environment.utils";
import { updateHistoryService } from "../update-history.service";
import { UpdateInstallService } from "../update-install.service";
import { releaseAssetName, webAssetName } from "../update-release.utils";
import type { RestartScheduler } from "./update-install.types";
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
	backupFileName: null,
	previousApiContractVersion: "0.9.0",
	previousSchemaVersion: null,
	incompatiblePlugins: [],
};
const tempDirs: string[] = [];
const stubs: MethodStub[] = [];
const originalPluginsPath = serverConfig.paths.plugins;

afterEach(() => {
	serverConfig.paths.plugins = originalPluginsPath;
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

	return {
		calls,
		scheduleRestart: () => calls.push("restart"),
		scheduleRollbackRestart: () => calls.push("rollback-restart"),
	};
}

function release(version = NEW_VERSION): AdminUpdateRelease {
	return {
		version,
		name: `ReelVault Server ${version}`,
		url: "",
		publishedAt: null,
		notes: null,
		minServerVersion: null,
		assets: [{ name: releaseAssetName("server", version), url: "http://127.0.0.1:1/archive", size: 2048 }],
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
		serverConfig.paths.plugins = join(emptyRoot(), "plugins");
		const root = emptyRoot();
		mkdirSync(join(root, PREVIOUS_DIR, "server"), { recursive: true });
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

	test("reports the linked backup, recorded contract/schema and plugins that require a newer server", async () => {
		const pluginsRoot = join(emptyRoot(), "plugins");
		serverConfig.paths.plugins = pluginsRoot;
		mkdirSync(join(pluginsRoot, "needs-new-host"), { recursive: true });
		writeFileSync(
			join(pluginsRoot, "needs-new-host", "plugin.json"),
			JSON.stringify({
				id: "org.example.needs-new-host",
				name: "Needs new host",
				version: "1.0.0",
				entry: "./index.mjs",
				capabilities: ["eventHandler"],
				minServerVersion: "1.5.0",
			}),
		);
		const root = emptyRoot();
		mkdirSync(join(root, PREVIOUS_DIR, "server"), { recursive: true });
		writeFileSync(join(root, PREVIOUS_DIR, "SERVER_VERSION"), "1.4.0");
		writeFileSync(
			join(root, PREVIOUS_DIR, "SERVER_META.json"),
			JSON.stringify({
				version: "1.4.0",
				apiContractVersion: "1.4.0",
				schemaVersion: "20261202042643_1.4.0_release",
				backupFileName: "reelvault_backup_pre_update.sqlite",
			}),
		);
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler() });

		const { plan } = await service.previewRollback("server");

		expect(plan).toMatchObject({
			targetVersion: "1.4.0",
			backupFileName: "reelvault_backup_pre_update.sqlite",
			previousApiContractVersion: "1.4.0",
			previousSchemaVersion: "20261202042643_1.4.0_release",
			incompatiblePlugins: [{ id: "org.example.needs-new-host", minServerVersion: "1.5.0" }],
		});
	});
});

function webRelease(version = NEW_VERSION, minServerVersion: string | null = null, size = 1024): AdminUpdateRelease {
	return {
		version,
		name: `ReelVault Web ${version}`,
		url: "",
		publishedAt: null,
		notes: null,
		minServerVersion,
		assets: [{ name: webAssetName(version), url: "http://127.0.0.1:1/web-archive", size }],
	};
}

function stubReleases(serverLatest: AdminUpdateRelease | null, webLatest: AdminUpdateRelease | null): void {
	const state: UpdateCheckState = {
		serverLatest,
		webLatest,
		serverUpdateAvailable: true,
		webRequiresServerUpdate: false,
		webUpdateAvailable: true,
		lastCheckedAt: null,
		serverLastError: null,
		webLastError: null,
	};
	stubs.push(
		stubMethod(updateCheckService, "checkLatest", () => Promise.resolve()),
		stubMethod(updateCheckService, "getState", () => state),
	);
}

/** An install root whose web UI is installed at `version`, so the web release is measured against it. */
function rootWithInstalledWeb(version: string): string {
	const root = emptyRoot();
	mkdirSync(join(root, "web"), { recursive: true });
	writeFileSync(join(root, "web", "version.json"), JSON.stringify({ version }));

	return root;
}

function serviceFor(root: string, restart = scheduler(), activeStreams = 0): UpdateInstallService {
	return new UpdateInstallService({ root, installType: "archive", restartScheduler: restart, countActiveStreams: () => activeStreams });
}

describe("combined update install preview", () => {
	test("describes both components and their shared contract, and leaves no job or restart behind", async () => {
		// Patch releases of one minor: the components carry their release versions,
		// the plan's contract is the minor's `X.Y.0`.
		const serverVersion = "99.7.2";
		const webVersion = "99.7.1";
		stubReleases(release(serverVersion), webRelease(webVersion));
		const restart = scheduler();
		const service = serviceFor(rootWithInstalledWeb("0.9.0"), restart);

		const { plan, fingerprint } = await service.previewInstallAll();

		const expectedPlan = {
			components: {
				server: { fromVersion: SERVER_VERSION, toVersion: serverVersion },
				web: { fromVersion: "0.9.0", toVersion: webVersion },
			},
			apiContractVersion: "99.7.0",
			activeStreams: 0,
			force: false,
		};
		expect(plan).toEqual(expectedPlan);
		expect(fingerprint).toBe(
			JSON.stringify({
				plan: expectedPlan,
				archives: {
					server: { name: releaseAssetName("server", serverVersion), size: 2048, checksum: null },
					web: { name: webAssetName(webVersion), size: 1024, checksum: null },
				},
			}),
		);
		expect(service.getJob()).toBeNull();
		expect(restart.calls).toEqual([]);
	});

	test("refuses a pair of releases that speak different API contracts", async () => {
		stubReleases(release("99.7.2"), webRelease("99.8.1"));
		const service = serviceFor(rootWithInstalledWeb("0.9.0"));

		await expect(service.previewInstallAll()).rejects.toMatchObject({
			category: "validation",
			code: "update.contract_mismatch",
			params: { serverContract: "99.7.0", webContract: "99.8.0" },
		});
	});
});

describe("combined update install preview refusals", () => {
	test("accepts a web release whose minimum server is the release being installed, though the running server is older", async () => {
		stubReleases(release(), webRelease(NEW_VERSION, NEW_VERSION));
		const service = serviceFor(rootWithInstalledWeb("0.9.0"));

		const { plan } = await service.previewInstallAll();

		expect(plan.components.web).toEqual({ fromVersion: "0.9.0", toVersion: NEW_VERSION });
	});

	test("refuses a web release that needs a server newer than the release being installed", async () => {
		stubReleases(release(), webRelease(NEW_VERSION, "99.1.0"));
		const service = serviceFor(rootWithInstalledWeb("0.9.0"));

		await expect(service.previewInstallAll()).rejects.toMatchObject({
			category: "validation",
			code: "update.server_too_old",
		});
	});

	test("refuses a combined install when the web UI is already at the release", async () => {
		stubReleases(release(), webRelease());
		const service = serviceFor(rootWithInstalledWeb(NEW_VERSION));

		await expect(service.previewInstallAll()).rejects.toMatchObject({ category: "validation", code: "update.up_to_date" });
	});

	test("refuses a combined install whose web archive is missing", async () => {
		stubReleases(release(), { ...webRelease(), assets: [] });
		const service = serviceFor(rootWithInstalledWeb("0.9.0"));

		await expect(service.previewInstallAll()).rejects.toMatchObject({
			category: "validation",
			code: "update.asset_missing",
			params: { version: NEW_VERSION, assetName: webAssetName(NEW_VERSION) },
		});
	});

	test("refuses a combined install when the web release is not in the check", async () => {
		stubReleases(release(), null);
		const service = serviceFor(rootWithInstalledWeb("0.9.0"));

		await expect(service.previewInstallAll()).rejects.toMatchObject({ category: "validation", code: "update.no_release_info" });
	});

	test("refuses a combined install that a stream restart would interrupt, and describes it once forced", async () => {
		stubReleases(release(), webRelease());
		const blocked = serviceFor(rootWithInstalledWeb("0.9.0"), scheduler(), 2);

		await expect(blocked.previewInstallAll()).rejects.toMatchObject({
			code: "update.blocked_active_streams",
			params: { activeStreams: 2 },
		});

		const { plan } = await serviceFor(rootWithInstalledWeb("0.9.0"), scheduler(), 2).previewInstallAll(true);

		expect(plan).toMatchObject({ activeStreams: 2, force: true });
	});

	test("refuses a combined install when the disk cannot hold the sum of both archives", async () => {
		const hugeArchive = 1_000_000_000_000_000;
		stubReleases(
			{ ...release(), assets: [{ name: assetName, url: "http://127.0.0.1:1/archive", size: hugeArchive }] },
			webRelease(NEW_VERSION, null, hugeArchive),
		);
		const service = serviceFor(rootWithInstalledWeb("0.9.0"));

		// Five times the summed archive sizes: the headroom factor applied to both archives together.
		await expect(service.previewInstallAll()).rejects.toMatchObject({
			category: "validation",
			code: "update.insufficient_disk_space",
			params: { requiredBytes: 10_000_000_000_000_000 },
		});
	});
});
