import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AdminUpdateRelease } from "@reelvault/sdk/common";
import { strToU8, zipSync } from "fflate";

import { SERVER_VERSION } from "@/config/version.constants";
import type { ArchiveFetcher } from "@/plugins/catalog/plugin-package/download.fetcher";
import { updateHistoryRepository } from "@/repositories/updates/update-history.repository";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { databaseMaintenanceService } from "@/services/admin/database/database-maintenance.service";
import type { PublishProgressInput } from "@/services/admin/database/maintenance-progress.publisher";
import type { RestartScheduler } from "@/services/updates/install/update-install.types";
import { detach } from "@/utils/async/promise.utils";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { updateCheckService, type UpdateCheckState } from "./update-check.service";
import { DISCARD_DIR } from "./update-environment.utils";
import { updateHistoryService } from "./update-history.service";
import { UpdateInstallService } from "./update-install.service";
import { releaseAssetName } from "./update-release.utils";

interface ProgressEvent {
	operationId: string;
	action: string;
	stage: string;
	target: string | undefined;
	completed: boolean;
	failed: boolean;
}

const progressEvents: ProgressEvent[] = [];
mockModuleWithRealExports("@/services/admin/database/maintenance-progress.publisher", {
	publishMaintenanceProgress: (input: PublishProgressInput) => {
		progressEvents.push({
			operationId: input.operationId,
			action: input.action,
			stage: input.stage,
			target: input.target,
			completed: input.completed === true,
			failed: input.failed === true,
		});

		return {
			operationId: input.operationId,
			action: input.action,
			stage: input.stage,
			...(input.target ? { target: input.target } : {}),
			at: new Date().toISOString(),
			completed: input.completed === true,
			failed: input.failed === true,
		};
	},
});

// Run history is written through the real update_history table; the rows are the assertion.
const db = useTestDatabase();

/** Real archive I/O: the install's only completion signals are the job and the run history. At 2 ms a poll, about 5 s. */
const PIPELINE_WAIT_ATTEMPTS = 2500;

const OLD_SERVER = "1.0.0";
// Derived from the running version so bumping the server package never makes
// the fixture release "not newer" than the server under test.
const [newMajor, newMinor, newPatch] = SERVER_VERSION.split(".").map(Number);
const NEW_SERVER = `${newMajor}.${newMinor}.${(newPatch ?? 0) + 1}`;
const OLD_WEB = "0.1.0";
// A combined install pairs two releases of one version: their API contracts are the versions, so they must match.
const NEW_WEB = NEW_SERVER;

const tempDirs: string[] = [];

function makeServerLayout(base: string, version: string): string {
	// Server archive layout: ReelVault/{bun, server, start.sh} — no web/, no bin/.
	const app = join(base, "ReelVault");
	mkdirSync(join(app, "server"), { recursive: true });
	mkdirSync(join(app, "bun"), { recursive: true });
	writeFileSync(join(app, "server", "package.json"), JSON.stringify({ version }));
	writeFileSync(join(app, "server", "index.ts"), `// server v${version}`);
	writeFileSync(join(app, "bun", "bun"), `bun-${version}`);
	writeFileSync(join(app, "start.sh"), `#!/bin/sh\n# launcher v${version}`);

	return app;
}

function packArchive(stagedApp: string): { bytes: Uint8Array; checksum: string } {
	const stagingDir = join(stagedApp, "..");
	const archivePath = join(stagingDir, "archive.tar.gz");
	Bun.spawnSync(["tar", "-czf", archivePath, "-C", stagingDir, "ReelVault"]);
	const bytes = new Uint8Array(readFileSync(archivePath));
	rmSync(archivePath, { force: true });

	return { bytes, checksum: createHash("sha256").update(bytes).digest("hex") };
}

function packZip(files: Record<string, string>): { bytes: Uint8Array; checksum: string } {
	const entries: Record<string, Uint8Array> = {};
	for (const [name, content] of Object.entries(files)) entries[name] = strToU8(content);
	const bytes = zipSync(entries, { level: 0 });

	return { bytes, checksum: createHash("sha256").update(bytes).digest("hex") };
}

const { bytes: webZipBytes, checksum: webZipChecksum } = packZip({
	"index.html": `<html>web v${NEW_WEB}</html>`,
	"version.json": JSON.stringify({ version: NEW_WEB }),
});
const webName = `reelvault-web-${NEW_WEB}.zip`;

const serverStaged = mkdtempSync(join(tmpdir(), "rv-pipeline-server-"));
tempDirs.push(serverStaged);
makeServerLayout(serverStaged, NEW_SERVER);
const { bytes: serverTarBytes, checksum: serverTarChecksum } = packArchive(join(serverStaged, "ReelVault"));

const serverName = `ReelVault-Server-${NEW_SERVER}-linux-x64.tar.gz`;
/** Which archive's checksum listing to corrupt, so one download fails verification while the other verifies. */
let corruptSums = { server: false, web: false };

const archiveServer = Bun.serve({
	port: 0,
	fetch: (request) => {
		const url = new URL(request.url);
		if (url.pathname === "/server/SHA256SUMS.txt") {
			const digest = corruptSums.server ? "0".repeat(64) : serverTarChecksum;

			return new Response(`${digest}  ${serverName}\n`, { headers: { "content-type": "text/plain" } });
		}
		if (url.pathname === `/server/${serverName}`) {
			return new Response(new Blob([serverTarBytes as BlobPart]), { headers: { "content-type": "application/gzip" } });
		}
		if (url.pathname === "/web/SHA256SUMS.txt") {
			const digest = corruptSums.web ? "0".repeat(64) : webZipChecksum;

			return new Response(`${digest}  ${webName}\n`, { headers: { "content-type": "text/plain" } });
		}
		if (url.pathname === `/web/${webName}`) {
			return new Response(new Blob([webZipBytes as BlobPart]), { headers: { "content-type": "application/zip" } });
		}

		return new Response("not found", { status: 404 });
	},
});
const serverArchiveUrl = `http://127.0.0.1:${archiveServer.port}/server/${serverName}`;
const serverSumsUrl = `http://127.0.0.1:${archiveServer.port}/server/SHA256SUMS.txt`;

const localFetcher: ArchiveFetcher = (url, init) => fetch(url, init);

function makeRoot(serverVersion: string, webVersion: string): string {
	const root = mkdtempSync(join(tmpdir(), "rv-pipeline-root-"));
	tempDirs.push(root);
	const src = mkdtempSync(join(tmpdir(), "rv-pipeline-src-"));
	tempDirs.push(src);
	makeServerLayout(src, serverVersion);
	// The installed web/ root carries version.json — the updater compares against it.
	const webDir = mkdtempSync(join(tmpdir(), "rv-pipeline-webinstall-"));
	tempDirs.push(webDir);
	writeFileSync(join(webDir, "index.html"), `<html>web v${webVersion}</html>`);
	writeFileSync(join(webDir, "version.json"), JSON.stringify({ version: webVersion }));
	Bun.spawnSync(["cp", "-a", `${join(src, "ReelVault")}/.`, root]);
	Bun.spawnSync(["cp", "-a", `${webDir}/.`, join(root, "web")]);
	writeFileSync(join(root, "settings.env"), "export APP_PORT=3030\n");
	mkdirSync(join(root, "data"), { recursive: true });
	writeFileSync(join(root, "data", "reelvault.db"), "db");

	return root;
}

function stubCheckState(serverLatest: AdminUpdateRelease | null, webLatest: AdminUpdateRelease | null): MethodStub[] {
	const state: UpdateCheckState = {
		serverLatest,
		webLatest,
		serverUpdateAvailable: Boolean(serverLatest),
		webRequiresServerUpdate: false,
		webUpdateAvailable: Boolean(webLatest),
		lastCheckedAt: new Date().toISOString(),
		serverLastError: null,
		webLastError: null,
	};
	return [stubMethod(updateCheckService, "checkLatest", () => Promise.resolve()), stubMethod(updateCheckService, "getState", () => state)];
}

function serverRelease(): AdminUpdateRelease {
	return {
		version: NEW_SERVER,
		name: `ReelVault Server ${NEW_SERVER}`,
		url: "",
		publishedAt: null,
		notes: null,
		minServerVersion: null,
		assets: [
			{ name: serverName, url: serverArchiveUrl, size: serverTarBytes.byteLength },
			{ name: "SHA256SUMS.txt", url: serverSumsUrl, size: 128 },
		],
	};
}

function fakeScheduler(): RestartScheduler & { calls: string[] } {
	const calls: string[] = [];

	return {
		calls,
		scheduleRestart: () => calls.push("restart"),
		scheduleRollbackRestart: () => calls.push("rollback-restart"),
	};
}

async function historyRows() {
	return (await updateHistoryService.list({ page: 1, limit: 50 })).data;
}

const stubs: MethodStub[] = [];

/**
 * Runs `start` with the archive downloads gated and the database backup gated, and asserts the backup
 * already runs while the download is blocked. Both gates are released before it returns, and it waits
 * for the restart the install schedules.
 */
async function expectBackupOverlapsDownload(input: {
	scheduler: ReturnType<typeof fakeScheduler>;
	start: (fetcher: ArchiveFetcher) => Promise<unknown>;
}): Promise<void> {
	const downloadGate = Promise.withResolvers<void>();
	const backupGate = Promise.withResolvers<void>();
	let backupStarted = false;
	const gatedFetcher: ArchiveFetcher = async (url, init) => {
		if (url.endsWith("SHA256SUMS.txt")) return localFetcher(url, init);
		await downloadGate.promise;

		return localFetcher(url, init);
	};
	stubs.push(
		stubMethod(databaseBackupService, "createBackup", async () => {
			backupStarted = true;
			await backupGate.promise;

			return {
				fileName: "reelvault_backup_overlap.sqlite",
				filePath: join(tmpdir(), "reelvault_backup_overlap.sqlite"),
				sizeBytes: 2,
				createdAt: new Date().toISOString(),
			};
		}),
		stubMethod(databaseMaintenanceService, "checkIntegrity", async () => ({ ok: true, messages: ["ok"] })),
	);

	try {
		await input.start(gatedFetcher);
		// The archive is still gated: only a backup started beside the download can be running already.
		await waitFor(() => backupStarted);
		expect(input.scheduler.calls).toEqual([]);
	} finally {
		downloadGate.resolve();
		backupGate.resolve();
	}

	await waitFor(() => input.scheduler.calls.length > 0, PIPELINE_WAIT_ATTEMPTS);
}

afterEach(() => {
	corruptSums = { server: false, web: false };
	progressEvents.length = 0;
	for (const stub of stubs.splice(0)) stub.restore();
});
afterAll(() => {
	restoreModuleMocks();
	detach(archiveServer.stop(true));
	for (const dir of tempDirs.splice(0)) removeTreeSync(dir);
});

describe("server update pipeline (local HTTP archive)", () => {
	test("downloads, verifies, extracts and swaps the server, leaves web untouched", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: localFetcher });
		stubs.push(...stubCheckState(serverRelease(), null));

		stubPreUpdateCheck();
		const started = await service.startInstall("server");
		expect(started).toEqual({ started: true, target: "server", version: NEW_SERVER });

		await waitFor(() => scheduler.calls.length > 0, PIPELINE_WAIT_ATTEMPTS);
		await waitFor(() => progressEvents.some((event) => event.stage === "completed"), PIPELINE_WAIT_ATTEMPTS);
		expect(service.getLastError("server")).toBeNull();
		expect(service.getJob()?.target).toBe("server");
		expect(service.getJob()?.state).toBe("restarting");
		expect(service.getJob()?.message).toContain("reelvault_backup_test.sqlite");
		expect(scheduler.calls).toEqual(["restart"]);
		expect(progressEvents.map((event) => event.stage)).toEqual(
			expect.arrayContaining(["downloading", "verifying", "extracting", "swapping", "restarting", "completed"]),
		);
		expect(new Set(progressEvents.map((event) => event.operationId)).size).toBe(1);
		expect(progressEvents[0]?.action).toBe("update-install");
		expect(progressEvents.at(-1)).toMatchObject({ stage: "completed", completed: true, failed: false });
		expect(await historyRows()).toEqual([
			expect.objectContaining({
				action: "install",
				target: "server",
				fromVersion: OLD_SERVER,
				toVersion: NEW_SERVER,
				backupFileName: "reelvault_backup_test.sqlite",
			}),
		]);
		expect(JSON.parse(readFileSync(join(root, ".previous", "SERVER_META.json"), "utf8"))).toMatchObject({
			version: OLD_SERVER,
			apiContractVersion: "1.0.0",
			backupFileName: "reelvault_backup_test.sqlite",
		});

		// New server is live, web was NOT touched
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(NEW_SERVER);
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain(`v${OLD_WEB}`);
		expect(readPreviousVersionOf(root, "server")).toBe(OLD_SERVER);
		expect(readFileSync(join(root, "settings.env"), "utf8")).toContain("APP_PORT");
		expect(readFileSync(join(root, "data", "reelvault.db"), "utf8")).toBe("db");
		expect(service.isRollbackAvailable("server")).toBe(true);
		expect(service.isRollbackAvailable("web")).toBe(false);

		removeTreeSync(root);
	});

	test("a checksum mismatch aborts the install and leaves the running version untouched", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: localFetcher });
		stubs.push(...stubCheckState(serverRelease(), null));

		corruptSums = { server: true, web: false };
		stubPreUpdateCheck();
		await service.startInstall("server");
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);

		expect(service.getLastError("server")).toBe("update.checksum_mismatch");
		expect(progressEvents).toContainEqual(expect.objectContaining({ stage: "failed", failed: true }));
		expect(scheduler.calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);
		expect(existsSync(join(root, ".previous"))).toBe(false);
		expect(existsSync(join(root, ".update-staging"))).toBe(false);

		removeTreeSync(root);
	});
});

/** The two database steps of a server install, stubbed so the tests write no real backup. */
function stubPreUpdateCheck(integrityOk = true): void {
	stubs.push(
		stubMethod(databaseBackupService, "createBackup", () =>
			Promise.resolve({
				fileName: "reelvault_backup_test.sqlite",
				filePath: join(tmpdir(), "reelvault_backup_test.sqlite"),
				sizeBytes: 2,
				createdAt: new Date().toISOString(),
			}),
		),
		stubMethod(databaseMaintenanceService, "checkIntegrity", () =>
			Promise.resolve(integrityOk ? { ok: true, messages: ["ok"] } : { ok: false, messages: ["row 3 missing from index"] }),
		),
	);
}

describe("server update database check", () => {
	test("starts the database backup while the server archive still downloads", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		stubs.push(...stubCheckState(serverRelease(), null));

		await expectBackupOverlapsDownload({
			scheduler,
			start: async (fetcher) => {
				const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: fetcher });
				await service.startInstall("server");
			},
		});

		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(NEW_SERVER);
		removeTreeSync(root);
	});

	test("a failed download lets the database backup it started with finish, without changing the outcome", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const backupStarted = Promise.withResolvers<void>();
		const backupGate = Promise.withResolvers<void>();
		const integrityRan = Promise.withResolvers<void>();
		let started = false;
		stubs.push(
			stubMethod(databaseBackupService, "createBackup", async () => {
				started = true;
				backupStarted.resolve();
				await backupGate.promise;

				return {
					fileName: "reelvault_backup_failed_download.sqlite",
					filePath: join(tmpdir(), "reelvault_backup_failed_download.sqlite"),
					sizeBytes: 2,
					createdAt: new Date().toISOString(),
				};
			}),
			stubMethod(databaseMaintenanceService, "checkIntegrity", async () => {
				integrityRan.resolve();

				return { ok: true, messages: ["ok"] };
			}),
		);
		const failingFetcher: ArchiveFetcher = async () => {
			throw new Error("network down");
		};
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: fakeScheduler(),
			archiveFetcher: failingFetcher,
		});
		stubs.push(...stubCheckState(serverRelease(), null));

		await service.startInstall("server");
		await waitFor(() => started);
		backupGate.resolve();
		await backupStarted.promise;
		await integrityRan.promise;
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);

		expect(service.getLastError("server")).toBe("plugin.download_failed");
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);
		removeTreeSync(root);
	});

	test("a failed integrity check stops the update before any file is replaced", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: localFetcher });
		stubs.push(...stubCheckState(serverRelease(), null));
		stubPreUpdateCheck(false);

		await service.startInstall("server");
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);

		expect(service.getLastError("server")).toBe("update.database_integrity_failed");
		expect(scheduler.calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);
		expect(existsSync(join(root, ".previous"))).toBe(false);

		removeTreeSync(root);
	});
});

describe("server update disk check", () => {
	test("an install the disk cannot hold is refused before anything is downloaded", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: fakeScheduler(),
			archiveFetcher: localFetcher,
		});
		const release = serverRelease();
		stubs.push(
			...stubCheckState({ ...release, assets: release.assets.map((asset) => ({ ...asset, size: Number.MAX_SAFE_INTEGER / 2 })) }, null),
		);

		await expect(service.startInstall("server")).rejects.toHaveProperty("code", "update.insufficient_disk_space");
		expect(service.getJob()).toBeNull();
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);

		removeTreeSync(root);
	});
});

describe("server update missing archive guard", () => {
	test("a release without the platform archive is refused before a job or history row starts", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const release = serverRelease();
		const archiveName = releaseAssetName("server", release.version);
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: fakeScheduler(),
			archiveFetcher: localFetcher,
		});
		stubs.push(...stubCheckState({ ...release, assets: release.assets.filter((asset) => asset.name !== archiveName) }, null));

		await expect(service.startInstall("server")).rejects.toMatchObject({
			code: "update.asset_missing",
			params: { version: NEW_SERVER, assetName: archiveName },
		});
		expect(service.getJob()).toBeNull();
		expect(await historyRows()).toEqual([]);

		removeTreeSync(root);
	});
});

describe("server update active streams guard", () => {
	test("a server install is refused while streams play, before anything is downloaded", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: scheduler,
			archiveFetcher: localFetcher,
			countActiveStreams: () => 2,
		});
		stubs.push(...stubCheckState(serverRelease(), null));

		await expect(service.startInstall("server")).rejects.toMatchObject({
			code: "update.blocked_active_streams",
			params: { activeStreams: 2 },
		});
		expect(service.getJob()).toBeNull();
		expect(scheduler.calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);

		removeTreeSync(root);
	});

	test("force runs the server install while streams play", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: scheduler,
			archiveFetcher: localFetcher,
			countActiveStreams: () => 2,
		});
		stubs.push(...stubCheckState(serverRelease(), null));
		stubPreUpdateCheck();

		await service.startInstall("server", null, { force: true });
		await waitFor(() => scheduler.calls.length > 0, PIPELINE_WAIT_ATTEMPTS);
		expect(scheduler.calls).toEqual(["restart"]);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(NEW_SERVER);

		removeTreeSync(root);
	});

	test("a server rollback is refused while streams play, before the previous version is read", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		mkdirSync(join(root, ".previous", "server"), { recursive: true });
		writeFileSync(join(root, ".previous", "SERVER_VERSION"), OLD_SERVER);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: scheduler,
			countActiveStreams: () => 1,
		});

		await expect(service.startRollback("server")).rejects.toMatchObject({
			code: "update.blocked_active_streams",
			params: { activeStreams: 1 },
		});
		expect(scheduler.calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);

		removeTreeSync(root);
	});

	test("a web install is never held back by streams", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: fakeScheduler(),
			archiveFetcher: localFetcher,
			countActiveStreams: () => 2,
		});
		stubs.push(...stubCheckState(null, webRelease()));

		await expect(service.startInstall("web")).resolves.toEqual({ started: true, target: "web", version: NEW_WEB });
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);
		expect(service.getLastError("web")).toBeNull();
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain(`web v${NEW_WEB}`);

		removeTreeSync(root);
	});
});

describe("server update cancel", () => {
	test("cancelling a download stops it, keeps the running version and records a cancelled run, not a failure", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const hangingFetcher: ArchiveFetcher = (_url, init) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
			});
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: scheduler,
			archiveFetcher: hangingFetcher,
		});
		stubs.push(...stubCheckState(serverRelease(), null));
		stubPreUpdateCheck();
		await service.startInstall("server");
		expect(service.cancelInstall("server")).toEqual({ target: "server" });
		await waitFor(async () => (await historyRows()).some((row) => row.status === "cancelled"), PIPELINE_WAIT_ATTEMPTS);

		expect(await historyRows()).toEqual([expect.objectContaining({ action: "install", target: "server", status: "cancelled" })]);
		expect(progressEvents).toContainEqual(expect.objectContaining({ stage: "cancelled" }));
		expect(service.getJob()).toBeNull();
		expect(service.getLastError("server")).toBeNull();
		expect(scheduler.calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);
		expect(existsSync(join(root, ".update-staging"))).toBe(false);

		removeTreeSync(root);
	});

	test("a cancel with no install of that component running is refused", () => {
		const service = new UpdateInstallService({ installType: "archive", restartScheduler: fakeScheduler() });

		let thrown: unknown = null;
		try {
			service.cancelInstall("web");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code: "update.not_running" });
	});
});

describe("web update pipeline (local HTTP zip, no restart)", () => {
	test("swaps web/ in place, keeps the server running, no restart scheduled", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: localFetcher });
		stubs.push(...stubCheckState(null, webRelease()));

		const started = await service.startInstall("web");
		expect(started).toEqual({ started: true, target: "web", version: NEW_WEB });

		// Web install finishes without a restart — the job disappears after the swap.
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);
		expect(service.getLastError("web")).toBeNull();
		expect(scheduler.calls).toEqual([]);

		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain(`web v${NEW_WEB}`);
		expect(JSON.parse(readFileSync(join(root, "web", "version.json"), "utf8")).version).toBe(NEW_WEB);
		// Server was NOT touched
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);
		expect(readPreviousVersionOf(root, "web")).toBe(OLD_WEB);
		expect(service.isRollbackAvailable("web")).toBe(true);
		expect(service.isRollbackAvailable("server")).toBe(false);

		// Web rollback is also restart-free
		progressEvents.length = 0;
		const rolledBack = await service.startRollback("web");
		expect(rolledBack.version).toBe(OLD_WEB);
		expect(progressEvents.map((event) => event.stage)).toEqual(["rollback.preparing", "rollback.swapping", "completed"]);
		expect(progressEvents[0]?.action).toBe("update-rollback");
		expect(progressEvents.at(-1)).toMatchObject({ completed: true, failed: false });
		expect(service.getJob()).toBeNull();
		expect(scheduler.calls).toEqual([]);
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain(`v${OLD_WEB}`);

		removeTreeSync(root);
	});
});

describe("update run history for the web UI", () => {
	test("opens and closes the install and the rollback with their outcomes", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: fakeScheduler(),
			archiveFetcher: localFetcher,
		});
		stubs.push(...stubCheckState(null, webRelease()));
		// The run row references its actor, so the admin must exist.
		await insertUsers(db.client(), { id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });

		await service.startInstall("web", "admin-1");
		await waitFor(
			async () => (await historyRows()).some((row) => row.action === "install" && row.status === "succeeded"),
			PIPELINE_WAIT_ATTEMPTS,
		);

		await service.startRollback("web", "admin-1");
		await waitFor(
			async () => (await historyRows()).some((row) => row.action === "rollback" && row.status === "succeeded"),
			PIPELINE_WAIT_ATTEMPTS,
		);

		expect(await historyRows()).toHaveLength(2);
		expect(await historyRows()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action: "install",
					target: "web",
					status: "succeeded",
					fromVersion: OLD_WEB,
					toVersion: NEW_WEB,
					actorUserId: "admin-1",
				}),
				expect.objectContaining({
					action: "rollback",
					target: "web",
					status: "succeeded",
					fromVersion: NEW_WEB,
					toVersion: OLD_WEB,
					actorUserId: "admin-1",
				}),
			]),
		);

		removeTreeSync(root);
	});
});

const webArchiveUrl = `http://127.0.0.1:${archiveServer.port}/web/${webName}`;
const webSumsUrl = `http://127.0.0.1:${archiveServer.port}/web/SHA256SUMS.txt`;

function webRelease(): AdminUpdateRelease {
	return {
		version: NEW_WEB,
		name: `ReelVault Web ${NEW_WEB}`,
		url: "",
		publishedAt: null,
		notes: null,
		minServerVersion: null,
		assets: [
			{ name: webName, url: webArchiveUrl, size: webZipBytes.byteLength },
			{ name: "SHA256SUMS.txt", url: webSumsUrl, size: 128 },
		],
	};
}

function readPreviousVersionOf(root: string, component: "server" | "web"): string {
	const marker = component === "server" ? "SERVER_VERSION" : "WEB_VERSION";

	return readFileSync(join(root, ".previous", marker), "utf8").trim();
}

/**
 * Blocks the discard area with a regular file, so `discardTree`'s mkdir of `.update-discard/` fails.
 * Discards use unique names (`<label>-<pid>-<seq>`), so a leftover folder inside the area no longer collides.
 */
function blockDiscardArea(root: string): void {
	writeFileSync(join(root, DISCARD_DIR), "discard area is not a directory\n");
}

describe("web UI rollback that cannot swap back", () => {
	test("reports the failed rollback to the caller and records it as failed", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: fakeScheduler(),
			archiveFetcher: localFetcher,
		});
		stubs.push(...stubCheckState(null, webRelease()));

		await service.startInstall("web");
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);
		blockDiscardArea(root);

		await expect(service.startRollback("web")).rejects.toMatchObject({ category: "internal", code: "update.rollback_failed" });
		expect(service.getLastError("web")).toBe("update.rollback_failed");
		expect(service.getJob()).toBeNull();
		await waitFor(
			async () => (await historyRows()).some((row) => row.action === "rollback" && row.status === "failed"),
			PIPELINE_WAIT_ATTEMPTS,
		);

		removeTreeSync(root);
	});
});

describe("combined update install verifies and swaps both components (local HTTP archives)", () => {
	test("starts the database backup while the releases still download", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		stubs.push(...stubCheckState(serverRelease(), webRelease()));

		await expectBackupOverlapsDownload({
			scheduler,
			start: async (fetcher) => {
				const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: fetcher });
				await service.startInstallAll();
			},
		});

		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(NEW_SERVER);
		expect(JSON.parse(readFileSync(join(root, "web", "version.json"), "utf8")).version).toBe(NEW_WEB);
		removeTreeSync(root);
	});

	test("replaces the web UI first and the server last, then schedules one restart and leaves the data alone", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: localFetcher });
		stubs.push(...stubCheckState(serverRelease(), webRelease()));
		stubPreUpdateCheck();

		const started = await service.startInstallAll();
		expect(started).toEqual({ started: true, versions: { server: NEW_SERVER, web: NEW_WEB } });

		await waitFor(() => scheduler.calls.length > 0, PIPELINE_WAIT_ATTEMPTS);
		expect(scheduler.calls).toEqual(["restart"]);
		// The web UI goes live first; the server is swapped last, because its restart ends the process.
		expect(progressEvents.filter((event) => event.stage === "swapping").map((event) => event.target)).toEqual(["web", "server"]);
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain(`web v${NEW_WEB}`);
		expect(JSON.parse(readFileSync(join(root, "web", "version.json"), "utf8")).version).toBe(NEW_WEB);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(NEW_SERVER);
		expect(readPreviousVersionOf(root, "web")).toBe(OLD_WEB);
		expect(readPreviousVersionOf(root, "server")).toBe(OLD_SERVER);
		expect(readFileSync(join(root, "settings.env"), "utf8")).toContain("APP_PORT");
		expect(readFileSync(join(root, "data", "reelvault.db"), "utf8")).toBe("db");
		expect(existsSync(join(root, ".update-staging"))).toBe(false);
		expect(service.getJob()).toMatchObject({ action: "update-install-all", target: "server", state: "restarting" });
		expect(service.getLastError("server")).toBeNull();
		expect(service.getLastError("web")).toBeNull();

		removeTreeSync(root);
	});

	test("a web archive that fails verification leaves the server untouched, though the server archive verified", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: localFetcher });
		stubs.push(...stubCheckState(serverRelease(), webRelease()));

		corruptSums = { server: false, web: true };
		stubPreUpdateCheck();
		await service.startInstallAll();
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);

		expect(service.getLastError("web")).toBe("update.checksum_mismatch");
		expect(service.getLastError("server")).toBeNull();
		expect(progressEvents).toContainEqual(expect.objectContaining({ stage: "failed", failed: true, target: "web" }));
		expect(scheduler.calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);
		expect(JSON.parse(readFileSync(join(root, "web", "version.json"), "utf8")).version).toBe(OLD_WEB);
		expect(existsSync(join(root, ".previous"))).toBe(false);
		expect(existsSync(join(root, ".update-staging"))).toBe(false);

		removeTreeSync(root);
	});

	test("a server archive that fails verification leaves the web UI untouched", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: localFetcher });
		stubs.push(...stubCheckState(serverRelease(), webRelease()));

		corruptSums = { server: true, web: false };
		stubPreUpdateCheck();
		await service.startInstallAll();
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);

		expect(service.getLastError("server")).toBe("update.checksum_mismatch");
		expect(service.getLastError("web")).toBeNull();
		expect(scheduler.calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain(`web v${OLD_WEB}`);
		expect(existsSync(join(root, ".previous"))).toBe(false);

		removeTreeSync(root);
	});
});

describe("combined update install failure, cancel and guards (local HTTP archives)", () => {
	test("a restart that cannot be scheduled rolls back both components to their previous versions", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: {
				scheduleRestart: () => {
					throw new Error("restart unavailable");
				},
				scheduleRollbackRestart: () => {
					throw new Error("restart unavailable");
				},
			},
			archiveFetcher: localFetcher,
		});
		stubs.push(...stubCheckState(serverRelease(), webRelease()));
		stubPreUpdateCheck();

		await service.startInstallAll();
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);

		expect(service.getLastError("server")).toBe("update.install_failed");
		expect(service.getLastError("web")).toBeNull();
		expect(progressEvents).toContainEqual(expect.objectContaining({ stage: "failed", failed: true, target: "server" }));
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);
		expect(JSON.parse(readFileSync(join(root, "web", "version.json"), "utf8")).version).toBe(OLD_WEB);
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain(`web v${OLD_WEB}`);
		expect(existsSync(join(root, ".previous"))).toBe(false);

		removeTreeSync(root);
	});

	test("a failed database integrity check stops the combined install before any file is replaced", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: localFetcher });
		stubs.push(...stubCheckState(serverRelease(), webRelease()));
		stubPreUpdateCheck(false);

		await service.startInstallAll();
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);

		expect(service.getLastError("server")).toBe("update.database_integrity_failed");
		expect(service.getLastError("web")).toBeNull();
		expect(scheduler.calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);
		expect(JSON.parse(readFileSync(join(root, "web", "version.json"), "utf8")).version).toBe(OLD_WEB);
		expect(existsSync(join(root, ".previous"))).toBe(false);

		removeTreeSync(root);
	});

	test("a restore that fails after a combined install failure reports update.install_rollback_failed", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: {
				scheduleRestart: () => {
					throw new Error("restart unavailable");
				},
				scheduleRollbackRestart: () => {
					throw new Error("restart unavailable");
				},
			},
			archiveFetcher: localFetcher,
		});
		stubs.push(...stubCheckState(serverRelease(), webRelease()));
		stubPreUpdateCheck();
		blockDiscardArea(root);

		await service.startInstallAll();
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);

		expect(service.getLastError("server")).toBe("update.install_rollback_failed");
		expect(service.getLastError("web")).toBeNull();

		removeTreeSync(root);
	});
});

describe("combined update install cancel and guards (local HTTP archives)", () => {
	test("cancelling a combined install while it downloads stops it from either component, records no failure and replaces nothing", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const hangingFetcher: ArchiveFetcher = (_url, init) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
			});
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: hangingFetcher });
		stubs.push(...stubCheckState(serverRelease(), webRelease()));
		stubPreUpdateCheck();

		await service.startInstallAll();
		expect(service.cancelInstall("web")).toEqual({ target: "web" });
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);

		expect(progressEvents).toContainEqual(expect.objectContaining({ stage: "cancelled" }));
		expect(service.getLastError("server")).toBeNull();
		expect(service.getLastError("web")).toBeNull();
		expect(scheduler.calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain(`web v${OLD_WEB}`);
		expect(existsSync(join(root, ".update-staging"))).toBe(false);

		removeTreeSync(root);
	});

	test("a combined install is refused while streams play, before anything is downloaded", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: scheduler,
			archiveFetcher: localFetcher,
			countActiveStreams: () => 2,
		});
		stubs.push(...stubCheckState(serverRelease(), webRelease()));

		await expect(service.startInstallAll()).rejects.toMatchObject({
			code: "update.blocked_active_streams",
			params: { activeStreams: 2 },
		});
		expect(service.getJob()).toBeNull();
		expect(scheduler.calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe(OLD_SERVER);
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain(`web v${OLD_WEB}`);

		removeTreeSync(root);
	});
});

describe("combined update install history", () => {
	test("writes one install run for both components, carrying both versions", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		const scheduler = fakeScheduler();
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: scheduler, archiveFetcher: localFetcher });
		stubs.push(...stubCheckState(serverRelease(), webRelease()));
		stubPreUpdateCheck();

		await service.startInstallAll();
		await waitFor(() => scheduler.calls.length > 0, PIPELINE_WAIT_ATTEMPTS);

		// Read back from the repository: the history list does not carry the components.
		const { data } = await updateHistoryRepository.findPage({ limit: 50, offset: 0 });
		expect(data).toEqual([
			expect.objectContaining({
				action: "install",
				target: "server",
				status: "running",
				fromVersion: OLD_SERVER,
				toVersion: NEW_SERVER,
				backupFileName: "reelvault_backup_test.sqlite",
				components: {
					server: { fromVersion: OLD_SERVER, toVersion: NEW_SERVER },
					web: { fromVersion: OLD_WEB, toVersion: NEW_WEB },
				},
			}),
		]);

		removeTreeSync(root);
	});
});

describe("stale update scratch cleanup", () => {
	test("a running update keeps its staging and discard trees", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		mkdirSync(join(root, ".update-staging", "server"), { recursive: true });
		writeFileSync(join(root, ".update-staging", "server", "held.txt"), "held");
		mkdirSync(join(root, ".update-discard"), { recursive: true });
		writeFileSync(join(root, ".update-discard", "held.txt"), "held");
		const hangingFetcher: ArchiveFetcher = (_url, init) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
			});
		const service = new UpdateInstallService({
			root,
			installType: "archive",
			restartScheduler: fakeScheduler(),
			archiveFetcher: hangingFetcher,
		});
		stubs.push(...stubCheckState(serverRelease(), null));
		stubPreUpdateCheck();
		await service.startInstall("server");

		await service.cleanupStaleArtifacts();

		expect(existsSync(join(root, ".update-staging", "server", "held.txt"))).toBe(true);
		expect(existsSync(join(root, ".update-discard", "held.txt"))).toBe(true);

		service.cancelInstall("server");
		await waitFor(() => service.getJob() === null, PIPELINE_WAIT_ATTEMPTS);
		removeTreeSync(root);
	});

	test("update scratch left by an interrupted update is removed when no update runs", async () => {
		const root = makeRoot(OLD_SERVER, OLD_WEB);
		mkdirSync(join(root, ".update-staging", "server"), { recursive: true });
		writeFileSync(join(root, ".update-staging", "server", "stale.txt"), "stale");
		mkdirSync(join(root, ".update-discard", "old"), { recursive: true });
		writeFileSync(join(root, ".update-discard", "old", "stale.txt"), "stale");
		const service = new UpdateInstallService({ root, installType: "archive", restartScheduler: fakeScheduler() });

		await service.cleanupStaleArtifacts();

		expect(existsSync(join(root, ".update-staging"))).toBe(false);
		expect(existsSync(join(root, ".update-discard"))).toBe(false);
		removeTreeSync(root);
	});
});
