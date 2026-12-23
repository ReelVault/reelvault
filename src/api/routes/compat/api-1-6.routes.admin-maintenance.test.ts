// awaits: sequential-file — each preview is issued before the apply call consumes its token
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Elysia } from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { databaseRestoreService } from "@/services/admin/database/database-restore.service";
import { clearConfirmations } from "@/services/admin/database/maintenance-confirmation.service";
import type { UpdateActionPlan } from "@/services/updates/install/update-preview.service";
import { updateInstallService } from "@/services/updates/update-install.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createLegacyApiRoutes } from "./api-1-6.routes";

useTestDatabase();

const app = new Elysia()
	.use(domainErrorsMiddleware)
	.use(apiRouter)
	.use(createLegacyApiRoutes((request) => apiRouter.handle(request)));
const stubs: MethodStub[] = [];

const headers = { authorization: "Bearer admin-maintenance", "content-type": "application/json" };

function makePlan(action: UpdateActionPlan["action"], targetVersion: string, force: boolean): UpdateActionPlan {
	const isInstall = action === "update-install";

	return {
		action,
		target: "server",
		installType: "archive",
		fromVersion: "1.0.0",
		targetVersion,
		assetName: isInstall ? `ReelVault-Server-${targetVersion}-linux-x64.tar.gz` : null,
		assetSize: isInstall ? 2048 : null,
		checksum: isInstall ? "a".repeat(64) : null,
		force,
		activeStreams: 0,
	};
}

function stubPreview(method: "previewInstall" | "previewRollback", action: UpdateActionPlan["action"], targetVersion: string): MethodStub {
	return stubMethod(updateInstallService, method, (_target: string, force: boolean) => {
		const preview = makePlan(action, targetVersion, force);

		return Promise.resolve({ plan: preview, fingerprint: JSON.stringify(preview) });
	});
}

const RESTORE_RESULT = {
	success: true,
	restarting: true,
	restoredFrom: "restored.sqlite",
	preRestoreBackup: "pre-restore.sqlite",
	manifestStatus: "valid" as const,
};

let backupsDir = "";
let originalBackupsDir = "";

beforeAll(() => databaseFactory.migrate());

beforeEach(() => {
	backupsDir = mkdtempSync(join(tmpdir(), "rv-compat-admin-maintenance-"));
	originalBackupsDir = serverConfig.paths.backups;
	systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
	clearRateLimitBuckets();
	clearConfirmations();
	stubs.push(
		stubSignedInSession("admin-maintenance", "admin"),
		stubPreview("previewInstall", "update-install", "1.1.0"),
		stubPreview("previewRollback", "update-rollback", "0.9.0"),
		stubMethod(updateInstallService, "startInstall", () => Promise.resolve({ started: true, target: "server", version: "1.1.0" })),
		stubMethod(updateInstallService, "startRollback", () => ({ started: true, target: "server", version: "0.9.0" })),
		stubMethod(databaseRestoreService, "restore", async () => RESTORE_RESULT),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.setRuntimeValue("paths.backups", originalBackupsDir);
	removeTreeSync(backupsDir);
	clearConfirmations();
	clearRateLimitBuckets();
});

function legacyPost(path: string, body: object): Promise<Response> {
	const payload = JSON.stringify(body);

	return app.handle(
		new Request(`http://localhost/v1${path}`, {
			method: "POST",
			headers: { ...headers, "content-length": String(Buffer.byteLength(payload)) },
			body: payload,
		}),
	);
}

async function previewToken(path: string, body: object): Promise<string> {
	const response = await legacyPost(path, body);
	expect(response.status).toBe(200);
	const preview = (await response.json()) as { confirmToken: string };

	return preview.confirmToken;
}

test("a 1.6 install apply runs the install when the preview token is sent without dryRun", async () => {
	const confirmToken = await previewToken("/admin/update/install/preview", { target: "server" });

	const response = await legacyPost("/admin/update/install", { target: "server", confirmToken });

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ started: true, target: "server", version: "1.1.0" });
});

test("a 1.6 rollback apply runs the rollback when the preview token is sent without dryRun", async () => {
	const confirmToken = await previewToken("/admin/update/rollback/preview", { target: "server" });

	const response = await legacyPost("/admin/update/rollback", { target: "server", confirmToken });

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ started: true, target: "server", version: "0.9.0" });
});

test("a 1.6 restore apply queues the restore when the preview token is sent without dryRun", async () => {
	const { fileName } = await databaseBackupService.createBackup();
	const confirmToken = await previewToken("/admin/database/restore/preview", { fileName });

	const response = await legacyPost("/admin/database/restore", { fileName, confirmToken });

	expect(response.status).toBe(202);
	expect(await response.json()).toEqual(RESTORE_RESULT);
});

test("the 1.6 dashboard view answers a repeat request from the private response cache", async () => {
	let dispatches = 0;
	const cachedApp = new Elysia()
		.use(domainErrorsMiddleware)
		.use(responseCacheMiddleware)
		.use(
			createLegacyApiRoutes((request) => {
				dispatches++;
				return apiRouter.handle(request);
			}),
		);
	const dashboard = (): Request =>
		new Request("http://localhost/v1/admin/dashboard-view", { headers: { authorization: "Bearer admin-maintenance" } });

	const first = await cachedApp.handle(dashboard());
	await first.text();
	const dispatchedOnce = dispatches;
	const second = await cachedApp.handle(dashboard());
	await second.text();

	expect(first.status).toBe(200);
	expect(dispatchedOnce).toBeGreaterThan(0);
	expect(second.status).toBe(200);
	expect(dispatches).toBe(dispatchedOnce);
	expect(second.headers.get("deprecation")).toBe("true");
});
