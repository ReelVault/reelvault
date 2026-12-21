import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { assertFreeSpaceFor, assertRollbackPreconditions, assertSameApiContract } from "@/services/updates/install/preconditions.guard";
import type { UpdateInstallState } from "@/services/updates/install/update-install.types";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";

/** Only `root` is read by the free-space check; the rest of the state stays inert. */
function installState(root: string): UpdateInstallState {
	return {
		logger: createLogger("PreconditionsGuardTest"),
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
	};
}

const roots: string[] = [];

afterEach(() => {
	// Temp install roots are removed through the shared synchronous tree delete below.
	for (const root of roots.splice(0)) removeTreeSync(root);
});

function createRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "rv-preconditions-root-"));
	roots.push(root);

	return root;
}

/** The refusal code of a combined install's contract check, or null when the two releases pass it. */
function refusalCodeOf(serverRelease: string, webRelease: string): string | null {
	try {
		assertSameApiContract(serverRelease, webRelease);

		return null;
	} catch (error) {
		if (error instanceof DomainError) return error.code;

		throw error;
	}
}

describe("assertSameApiContract", () => {
	test("lets a server 1.5.2 release install alongside a web 1.5.0 release, since both speak the 1.5 contract", () => {
		expect(refusalCodeOf("1.5.2", "1.5.0")).toBeNull();
	});

	test("refuses a server 1.6.0 release with a web 1.5.0 release as a contract mismatch", () => {
		expect(() => assertSameApiContract("1.6.0", "1.5.0")).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "update.contract_mismatch",
				params: { serverContract: "1.6.0", webContract: "1.5.0" },
			}),
		);
	});

	test("refuses a server 1.5.2 release with a web 1.4.9 release, since the 1.4 web UI speaks another contract", () => {
		expect(refusalCodeOf("1.5.2", "1.4.9")).toBe("update.contract_mismatch");
	});
});

describe("assertFreeSpaceFor", () => {
	test("lets the install proceed when the volume reading never settles within the deadline", async () => {
		const state = installState("/install-root");

		await expect(
			assertFreeSpaceFor(
				state,
				1,
				() =>
					new Promise<never>(() => {
						// Never settles: the deadline must cut the reading off.
					}),
				20,
			),
		).resolves.toBeUndefined();
	});

	test("lets the install proceed when the volume cannot be read", async () => {
		const state = installState("/install-root");

		await expect(assertFreeSpaceFor(state, 1, () => Promise.reject(new Error("mount gone")))).resolves.toBeUndefined();
	});

	test("refuses the install when the free bytes cannot hold the archives with headroom", async () => {
		const state = installState("/install-root");

		// One free byte against a 1-byte archive: the five-fold headroom needs five.
		await expect(assertFreeSpaceFor(state, 1, () => Promise.resolve({ bsize: 1, bavail: 1 }))).rejects.toMatchObject({
			category: "validation",
			code: "update.insufficient_disk_space",
			params: { requiredBytes: 5, freeBytes: 1 },
		});
	});

	test("lets the install proceed when the free bytes hold the archives with headroom", async () => {
		const state = installState("/install-root");

		// 1024 blocks of 1024 bytes free against a 200-byte archive: the headroom needs 1000.
		await expect(assertFreeSpaceFor(state, 200, () => Promise.resolve({ bsize: 1024, bavail: 1024 }))).resolves.toBeUndefined();
	});

	test("counts the existing .previous tree in the required bytes", async () => {
		const root = createRoot();
		mkdirSync(join(root, ".previous", "server"), { recursive: true });
		writeFileSync(join(root, ".previous", "server", "payload"), new Uint8Array(100));
		const state = installState(root);

		// 5 * 10 archive bytes + 100 bytes of existing .previous = 150; 120 is not enough, 150 is.
		await expect(assertFreeSpaceFor(state, 10, () => Promise.resolve({ bsize: 1, bavail: 120 }))).rejects.toMatchObject({
			category: "validation",
			code: "update.insufficient_disk_space",
			params: { requiredBytes: 150, freeBytes: 120 },
		});
		await expect(assertFreeSpaceFor(state, 10, () => Promise.resolve({ bsize: 1, bavail: 150 }))).resolves.toBeUndefined();
	});

	test("measures the .previous tree again after a swap replaced it", async () => {
		const root = createRoot();
		mkdirSync(join(root, ".previous", "server"), { recursive: true });
		writeFileSync(join(root, ".previous", "server", "payload"), new Uint8Array(100));
		const state = installState(root);

		// 5 * 10 archive bytes + 100 bytes of .previous = 150; 140 free is not enough.
		await expect(assertFreeSpaceFor(state, 10, () => Promise.resolve({ bsize: 1, bavail: 140 }))).rejects.toMatchObject({
			code: "update.insufficient_disk_space",
			params: { requiredBytes: 150, freeBytes: 140 },
		});

		// A swap moves the old tree aside and a 300-byte one in, which also moves the directory's mtime.
		mkdirSync(join(root, ".previous", "web"), { recursive: true });
		writeFileSync(join(root, ".previous", "web", "payload"), new Uint8Array(300));
		utimesSync(join(root, ".previous"), new Date("2023-01-01T00:00:00Z"), new Date("2023-01-01T00:00:00Z"));

		// The new state is 5 * 10 + 400 = 450, so the stale 150 must not be reused.
		await expect(assertFreeSpaceFor(state, 10, () => Promise.resolve({ bsize: 1, bavail: 440 }))).rejects.toMatchObject({
			code: "update.insufficient_disk_space",
			params: { requiredBytes: 450, freeBytes: 440 },
		});
	});

	test("refuses the install when the data root holding the archive is full, though the install root has room", async () => {
		const installRoot = createRoot();
		const dataRoot = createRoot();
		const originalTasks = serverConfig.paths.tasks;
		serverConfig.paths.tasks = dataRoot;
		try {
			// The install root answers 1000 free bytes for a 50-byte requirement, the data root only 1 for the 10-byte archive.
			await expect(
				assertFreeSpaceFor(installState(installRoot), 10, (path) =>
					Promise.resolve(path === dataRoot ? { bsize: 1, bavail: 1 } : { bsize: 1, bavail: 1000 }),
				),
			).rejects.toMatchObject({
				category: "validation",
				code: "update.insufficient_disk_space",
				params: { requiredBytes: 10, freeBytes: 1 },
			});
		} finally {
			serverConfig.paths.tasks = originalTasks;
		}
	});
});

/** The refusal code of the rollback preconditions, or null when a rollback may start. */
function rollbackRefusalCodeOf(state: UpdateInstallState, target: "server" | "web"): string | null {
	try {
		assertRollbackPreconditions(state, target);

		return null;
	} catch (error) {
		if (error instanceof DomainError) return error.code;

		throw error;
	}
}

describe("assertRollbackPreconditions", () => {
	test("refuses a rollback whose marker has no backed-up tree behind it", () => {
		const root = createRoot();
		mkdirSync(join(root, ".previous"), { recursive: true });
		writeFileSync(join(root, ".previous", "SERVER_VERSION"), "1.0.0");

		expect(rollbackRefusalCodeOf(installState(root), "server")).toBe("update.no_previous_version");
	});

	test("lets a rollback proceed when the marker covers a backed-up tree", () => {
		const root = createRoot();
		mkdirSync(join(root, ".previous", "server"), { recursive: true });
		writeFileSync(join(root, ".previous", "SERVER_VERSION"), "1.0.0");

		expect(rollbackRefusalCodeOf(installState(root), "server")).toBeNull();
	});

	test("refuses a server rollback when the live database has migration tags the previous version does not know", () => {
		const root = createRoot();
		mkdirSync(join(root, ".previous", "server", "src", "integrations", "drizzle-orm", "migrations", "20260101000000_old_release"), {
			recursive: true,
		});
		writeFileSync(
			join(root, ".previous", "server", "src", "integrations", "drizzle-orm", "migrations", "20260101000000_old_release", "migration.sql"),
			"",
		);
		writeFileSync(join(root, ".previous", "SERVER_VERSION"), "1.0.0");
		const stub = stubMethod(databaseMaintenanceRepository, "getAppliedMigrationTags", () => [
			"20260101000000_old_release",
			"20260202000000_new_release",
		]);
		try {
			expect(rollbackRefusalCodeOf(installState(root), "server")).toBe("database.schema_newer");
		} finally {
			stub.restore();
		}
	});

	test("lets a server rollback proceed when the previous version knows every applied migration tag", () => {
		const root = createRoot();
		mkdirSync(join(root, ".previous", "server", "src", "integrations", "drizzle-orm", "migrations", "20260101000000_old_release"), {
			recursive: true,
		});
		writeFileSync(
			join(root, ".previous", "server", "src", "integrations", "drizzle-orm", "migrations", "20260101000000_old_release", "migration.sql"),
			"",
		);
		writeFileSync(join(root, ".previous", "SERVER_VERSION"), "1.0.0");
		const stub = stubMethod(databaseMaintenanceRepository, "getAppliedMigrationTags", () => ["20260101000000_old_release"]);
		try {
			expect(rollbackRefusalCodeOf(installState(root), "server")).toBeNull();
		} finally {
			stub.restore();
		}
	});
});
