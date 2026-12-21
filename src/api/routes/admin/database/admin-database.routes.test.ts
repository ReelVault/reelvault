import { Database } from "bun:sqlite";
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertUsers, selectAdminAuditLogs } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../../tests/helpers/wait.helper";
import { adminDatabaseRoutes } from "./admin-database.routes";

const UPLOAD_SETTING = "system.database.backupUploadEnabled";
const BACKUP_NAME_PATTERN = /^reelvault_backup_.+\.sqlite$/;
const UPLOAD_NAME_PATTERN = /^reelvault_backup_upload_.+\.sqlite$/;
const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminDatabaseRoutes);
const stubs: Array<{ restore(): void }> = [];
let backupsDir: string;
let originalBackupsDir: string;

beforeEach(async () => {
	clearRateLimitBuckets();
	backupsDir = mkdtempSync(join(tmpdir(), "rv-admin-db-routes-"));
	originalBackupsDir = serverConfig.paths.backups;
	systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
	await insertUsers(db.client(), { id: "admin-1", name: "admin-1", email: "admin-1@example.com", emailVerified: true, role: "admin" });
	stubs.push(stubSignedInSession("admin-1", "admin"));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.setRuntimeValue("paths.backups", originalBackupsDir);
	systemSettingsStore.setRuntimeValue(UPLOAD_SETTING, false);
	removeTreeSync(backupsDir);
});

const headers = { authorization: "Bearer admin" };

beforeAll(() => databaseFactory.migrate());

async function readBackupAudit(resourceId: string) {
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((row) => row.resourceId === resourceId));

	return (await selectAdminAuditLogs(db.client())).find((row) => row.resourceId === resourceId);
}

test("creating a backup returns the stored backup and records who created it", async () => {
	const response = await app.handle(new Request("http://localhost/admin/database/backups", { method: "POST", headers }));

	expect(response.status).toBe(201);
	const backup = (await response.json()) as { fileName: string; sizeBytes: number; manifestStatus: string };
	expect(backup.fileName).toMatch(BACKUP_NAME_PATTERN);
	expect(backup.manifestStatus).toBe("valid");
	expect((await stat(join(backupsDir, backup.fileName))).size).toBe(backup.sizeBytes);
	expect(await readBackupAudit(backup.fileName)).toMatchObject({
		action: "create",
		resourceType: "database_backup",
		summary: "origin: manual",
		actorUserId: "admin-1",
		afterJson: JSON.stringify({ sizeBytes: backup.sizeBytes }),
	});
});

test("uploading a valid backup returns the stored backup with its manifest and records the upload", async () => {
	systemSettingsStore.setRuntimeValue(UPLOAD_SETTING, true);
	const sourcePath = join(backupsDir, "source.sqlite");
	const source = new Database(sourcePath);
	source.run("CREATE TABLE __drizzle_migrations (id INTEGER)");
	source.close();
	const upload = new File([await Bun.file(sourcePath).arrayBuffer()], "server.sqlite");
	const form = new FormData();
	form.set("file", upload);

	const response = await app.handle(new Request("http://localhost/admin/database/backups", { method: "POST", headers, body: form }));

	expect(response.status).toBe(201);
	const backup = (await response.json()) as { fileName: string; sizeBytes: number; manifestStatus: string };
	expect(backup.fileName).toMatch(UPLOAD_NAME_PATTERN);
	expect(backup.manifestStatus).toBe("valid");
	expect(backup.sizeBytes).toBe(upload.size);
	expect((await stat(join(backupsDir, backup.fileName))).size).toBe(upload.size);
	expect(await readBackupAudit(backup.fileName)).toMatchObject({
		action: "create",
		resourceType: "database_backup",
		summary: "origin: upload",
		actorUserId: "admin-1",
		afterJson: JSON.stringify({ sizeBytes: upload.size }),
	});
});

test("previewing a restore reports the remap plan without recording an audit entry", async () => {
	const created = await app.handle(new Request("http://localhost/admin/database/backups", { method: "POST", headers }));
	const backup = (await created.json()) as { fileName: string };
	const body = JSON.stringify({ fileName: backup.fileName, pathRemap: [{ from: "/old/movies", to: "/new/movies" }] });

	const response = await app.handle(
		new Request("http://localhost/admin/database/restore", {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body,
		}),
	);

	expect(response.status).toBe(200);
	const preview = (await response.json()) as {
		fileName: string;
		secretFingerprintMismatch: boolean;
		missingSecretFingerprint: boolean;
		pathRemap: { mappings: Array<{ from: string; to: string }> };
	};
	expect(preview.fileName).toBe(backup.fileName);
	// The backup was just taken by this server: its fingerprint matches and is present.
	expect(preview.secretFingerprintMismatch).toBe(false);
	expect(preview.missingSecretFingerprint).toBe(false);
	expect(preview.pathRemap.mappings).toEqual([{ from: "/old/movies", to: "/new/movies" }]);
	expect((await selectAdminAuditLogs(db.client())).some((row) => row.resourceType === "database_restore")).toBe(false);
});

test("previewing with a relative library root returns the mapping error code", async () => {
	const created = await app.handle(new Request("http://localhost/admin/database/backups", { method: "POST", headers }));
	const backup = (await created.json()) as { fileName: string };
	const body = JSON.stringify({ fileName: backup.fileName, pathRemap: [{ from: "old/movies", to: "/new/movies" }] });

	const response = await app.handle(
		new Request("http://localhost/admin/database/restore", {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body,
		}),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "database.restore_invalid_path_mapping", params: { reason: "not_absolute" } });
});

test("a backup download reports the manifest status without changing the file", async () => {
	const created = await app.handle(new Request("http://localhost/admin/database/backups", { method: "POST", headers }));
	const backup = (await created.json()) as { fileName: string };

	const download = await app.handle(new Request(`http://localhost/admin/database/backups/${backup.fileName}`, { headers }));

	expect(download.status).toBe(200);
	expect(download.headers.get("X-Backup-Manifest-Status")).toBe("valid");
});
