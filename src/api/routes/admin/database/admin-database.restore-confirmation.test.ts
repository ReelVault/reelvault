import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { writeBackupManifest } from "@/services/admin/database/backup-manifest.utils";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { databaseRestoreService } from "@/services/admin/database/database-restore.service";
import { clearConfirmations } from "@/services/admin/database/maintenance-confirmation.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import { insertLibraries, insertUsers, selectAdminAuditLogs } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../../tests/helpers/wait.helper";
import { adminDatabaseRoutes } from "./admin-database.routes";

const requireModule = createRequire(import.meta.url);
const realHashBackupFile = (
	requireModule("@/services/admin/database/backup-file-hash.utils") as typeof import("@/services/admin/database/backup-file-hash.utils")
).hashBackupFile;
let hashCalls = 0;

// The hash is the expensive step a restore preview must pay once per inspection. Count it without changing what it computes.
mockModuleWithRealExports("@/services/admin/database/backup-file-hash.utils", {
	hashBackupFile: (path: string) => {
		hashCalls++;

		return realHashBackupFile(path);
	},
});
afterAll(() => restoreModuleMocks());

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminDatabaseRoutes);
const stubs: Array<{ restore(): void }> = [];
const headers = { authorization: "Bearer admin" };
const OPERATION_ID_PATTERN = /^[0-9a-f-]{36}$/;
let backupsDir: string;
let originalBackupsDir: string;

const restoreResult = {
	success: true,
	restarting: true,
	restoredFrom: "restored.sqlite",
	preRestoreBackup: "pre-restore.sqlite",
	manifestStatus: "valid" as const,
};

beforeAll(() => databaseFactory.migrate());

beforeEach(async () => {
	backupsDir = mkdtempSync(join(tmpdir(), "rv-restore-confirmation-"));
	originalBackupsDir = serverConfig.paths.backups;
	systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
	clearRateLimitBuckets();
	clearConfirmations();
	await insertUsers(db.client(), { id: "admin-1", name: "admin-1", email: "admin-1@example.com", emailVerified: true, role: "admin" });
	stubs.push(stubSignedInSession("admin-1", "admin"));
	stubs.push(
		stubMethod(
			databaseRestoreService,
			"restore",
			(_file: string, _root: string, _db: string, _cwd: string, options?: { onValidated?: (() => void) | undefined }) => {
				options?.onValidated?.();
				return Promise.resolve(restoreResult);
			},
		),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.setRuntimeValue("paths.backups", originalBackupsDir);
	removeTreeSync(backupsDir);
	clearConfirmations();
});

async function post(path: string, body: object): Promise<Response> {
	return await app.handle(
		new Request(`http://localhost/admin${path}`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	);
}

async function createBackupName(): Promise<string> {
	// No JSON body: the create route's only body field is an uploaded file, so `{}` is refused as a missing file.
	const response = await app.handle(new Request("http://localhost/admin/database/backups", { method: "POST", headers }));
	const backup = (await response.json()) as { fileName: string };

	return backup.fileName;
}

async function preview(fileName: string, force = false): Promise<{ confirmToken: string; operationId: string; expiresAt: string }> {
	const response = await post("/database/restore", { fileName, force });
	expect(response.status).toBe(200);

	return (await response.json()) as { confirmToken: string; operationId: string; expiresAt: string };
}

test("a preview issues a restore token for the acting admin and stays un-audited", async () => {
	const fileName = await createBackupName();
	const response = await post("/database/restore", { fileName });

	expect(response.status).toBe(200);
	const body = (await response.json()) as {
		fileName: string;
		manifestStatus: string;
		confirmToken: string;
		operationId: string;
		expiresAt: string;
	};
	expect(body.fileName).toBe(fileName);
	expect(body.manifestStatus).toBe("valid");
	expect(body.confirmToken.startsWith("rv1.database-restore.")).toBe(true);
	expect(body.operationId).toMatch(OPERATION_ID_PATTERN);
	expect(body.expiresAt).toBe(new Date(body.expiresAt).toISOString());
	expect((await selectAdminAuditLogs(db.client())).some((row) => row.resourceType === "database_restore")).toBe(false);
});

test("a restore without a confirmation token is refused with the confirmation error code", async () => {
	const fileName = await createBackupName();
	const response = await post("/database/restore", { dryRun: false, fileName });

	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.confirmation_required" });
});

test("a confirmed restore returns the queued result and records the admin and operation", async () => {
	const fileName = await createBackupName();
	const confirmation = await preview(fileName);
	const response = await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken });

	expect(response.status).toBe(202);
	expect(await response.json()).toEqual(restoreResult);
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((row) => row.resourceType === "database_restore"));
	expect((await selectAdminAuditLogs(db.client())).find((row) => row.resourceType === "database_restore")).toMatchObject({
		action: "update",
		resourceId: fileName,
		actorUserId: "admin-1",
		afterJson: JSON.stringify({ restarting: true, operationId: confirmation.operationId }),
	});
});

test("a restore blocked by active streams keeps its token usable for the forced retry", async () => {
	const fileName = await createBackupName();
	const confirmation = await preview(fileName, false);
	stubs.push(
		stubMethod(
			databaseRestoreService,
			"restore",
			(
				_file: string,
				_root: string,
				_db: string,
				_cwd: string,
				options?: { force?: boolean | undefined; onValidated?: (() => void) | undefined },
			) => {
				if (options?.force !== true) {
					throw new DomainError("conflict", "Restore is blocked while streams are active", {
						code: "database.restore_blocked_active_streams",
						params: { activeStreams: 1 },
					});
				}
				options.onValidated?.();

				return Promise.resolve(restoreResult);
			},
		),
	);

	const blocked = await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken, force: false });
	expect(blocked.status).toBe(409);
	expect(await blocked.json()).toMatchObject({ code: "database.restore_blocked_active_streams" });

	const retry = await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken, force: true });
	expect(retry.status).toBe(202);
	expect(await retry.json()).toEqual(restoreResult);
});

test("a restore failure after validation does not leave the confirmation token reusable", async () => {
	const fileName = await createBackupName();
	const confirmation = await preview(fileName, false);
	stubs.push(
		stubMethod(
			databaseRestoreService,
			"restore",
			(_file: string, _root: string, _db: string, _cwd: string, options?: { onValidated?: (() => void) | undefined }) => {
				options?.onValidated?.();
				throw new DomainError("internal", "staging write failed", { code: "database.backup_failed" });
			},
		),
	);

	const first = await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken });
	expect(first.status).toBe(500);

	const replay = await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken });
	expect(replay.status).toBe(409);
	expect(await replay.json()).toMatchObject({ code: "maintenance.invalid_token" });
});

test("hashes a valid backup once to issue its restore token", async () => {
	const { fileName } = await databaseBackupService.createBackup();
	const hashesBefore = hashCalls;

	const response = await post("/database/restore", { fileName });

	expect(response.status).toBe(200);
	expect(hashCalls - hashesBefore).toBe(1);
});

test("hashes a valid backup once to verify its restore token", async () => {
	const { fileName } = await databaseBackupService.createBackup();
	const confirmation = await preview(fileName);
	const hashesBefore = hashCalls;

	const response = await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken });

	expect(response.status).toBe(202);
	expect(hashCalls - hashesBefore).toBe(1);
});

test("a backup replaced between preview and confirm refuses the restore token", async () => {
	const firstPath = join(backupsDir, "replaceable.sqlite");
	db.sqlite().run(`VACUUM INTO '${firstPath}'`);
	await writeBackupManifest(firstPath, {});
	const confirmation = await preview("replaceable.sqlite");
	await insertLibraries(db.client(), { id: "lib-after-preview", name: "After", type: "movies" });
	const secondPath = join(backupsDir, "replacement.sqlite");
	db.sqlite().run(`VACUUM INTO '${secondPath}'`);
	await writeBackupManifest(secondPath, {});
	copyFileSync(secondPath, firstPath);
	copyFileSync(`${secondPath}.manifest.json`, `${firstPath}.manifest.json`);

	const response = await post("/database/restore", {
		dryRun: false,
		fileName: "replaceable.sqlite",
		confirmToken: confirmation.confirmToken,
	});

	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.token_state_changed" });
});

test("refuses a restore preview for a missing backup", async () => {
	const response = await post("/database/restore", { fileName: "missing.sqlite" });

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "database.backup_not_found" });
});

test("refuses a restore preview whose backup sidecar is corrupt", async () => {
	const { fileName, filePath } = await databaseBackupService.createBackup();
	writeFileSync(`${filePath}.manifest.json`, "{not json");

	const response = await post("/database/restore", { fileName });

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({
		code: "database.restore_invalid_manifest",
		params: { fileName, reason: "malformed_manifest" },
	});
});

test("hashes a legacy backup once in total when issuing a restore token", async () => {
	const { fileName } = await databaseBackupService.createBackup();
	rmSync(join(backupsDir, `${fileName}.manifest.json`));
	const hashesBefore = hashCalls;

	const response = await post("/database/restore", { fileName });

	expect(response.status).toBe(200);
	expect(((await response.json()) as { manifestStatus: string }).manifestStatus).toBe("legacy");
	expect(hashCalls - hashesBefore).toBe(1);
});

test("a consumed restore token cannot authorize a second restore", async () => {
	const fileName = await createBackupName();
	const confirmation = await preview(fileName);
	expect((await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken })).status).toBe(202);

	const second = await post("/database/restore", { dryRun: false, fileName, confirmToken: confirmation.confirmToken });

	expect(second.status).toBe(409);
	expect(await second.json()).toMatchObject({ code: "maintenance.invalid_token" });
});
