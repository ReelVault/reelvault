import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { env } from "@/config/env.config";
import { databaseRestoreService } from "@/services/admin/database/database-restore.service";
import { clearConfirmations } from "@/services/admin/database/maintenance-confirmation.service";
import { firstRunSetupService } from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";

import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { setupRoutes } from "./setup.routes";

const TEST_TOKEN = "setup-restore-token-0123456789abcdef";
const previousTokenEnabled = env.SETUP_TOKEN_ENABLED;
const previousToken = env.SETUP_TOKEN;

const db = useTestDatabase();
const app = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(setupRoutes);
const stubs: Array<{ restore(): void }> = [];

const preview = {
	fileName: "nightly.sqlite",
	manifestStatus: "valid" as const,
	backup: {
		fileName: "nightly.sqlite",
		sizeBytes: 4096,
		createdAt: "2026-01-01T00:00:00.000Z",
		serverVersion: "1.7.0",
		schemaVersion: "1.7.0_release",
		migrationTags: ["1.7.0_release"],
	},
	tables: [{ table: "users", rows: 2 }],
	migration: {
		direction: "same" as const,
		backupApplied: 1,
		liveApplied: 1,
		liveTotal: 1,
		pendingAfterRestore: 0,
		backupTags: ["1.7.0_release"],
	},
	activeStreams: 0,
	blockedByStreams: false,
	diskSpace: { requiredBytes: 8192, availableBytes: 1_000_000, sufficient: true },
	pathRemap: { mappings: [], rewrites: { libraryPaths: 0, mediaFiles: 0 }, unmappedRoots: [] },
	secretFingerprintMismatch: false,
	missingSecretFingerprint: false,
};

const restoreResult = {
	success: true,
	restarting: true,
	restoredFrom: "nightly.sqlite",
	preRestoreBackup: "reelvault_backup_pre_restore.sqlite",
	manifestStatus: "valid" as const,
};

beforeEach(() => {
	clearRateLimitBuckets();
	clearConfirmations();
	env.SETUP_TOKEN_ENABLED = "true";
	env.SETUP_TOKEN = TEST_TOKEN;
});

afterEach(() => {
	env.SETUP_TOKEN_ENABLED = previousTokenEnabled;
	env.SETUP_TOKEN = previousToken;
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	clearConfirmations();
});

function restoreRequest(body: object, token: string | null = TEST_TOKEN): Request {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (token !== null) headers["x-setup-token"] = token;

	return new Request("http://localhost/v1/setup/restore", { method: "POST", headers, body: JSON.stringify(body) });
}

test("refuses setup restore without the configured setup token", async () => {
	const response = await app.handle(restoreRequest({ fileName: "nightly.sqlite" }, null));

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.setup_token_invalid" });
});

test("refuses setup restore once an administrator exists", async () => {
	await insertUsers(db.client(), {
		id: "admin-1",
		name: "admin-1",
		email: "admin-1@example.com",
		emailVerified: true,
		role: "admin",
	});

	const response = await app.handle(restoreRequest({ fileName: "nightly.sqlite" }));

	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "auth.setup_completed" });
});

test("previews and confirms a clean-install restore with the setup token, skipping setup after the restart", async () => {
	stubs.push(
		stubMethod(databaseRestoreService, "previewWithFingerprint", async () => ({ preview, fingerprint: "fingerprint-1" })),
		stubMethod(
			databaseRestoreService,
			"restore",
			(
				_fileName: string,
				_rootDir: string,
				_dbName: string,
				_cwd: string,
				options?: { actorUserId?: string | undefined; onValidated?: (() => void) | undefined },
			) => {
				options?.onValidated?.();

				return Promise.resolve(restoreResult);
			},
		),
	);

	const previewResponse = await app.handle(restoreRequest({ fileName: "nightly.sqlite" }));

	expect(previewResponse.status).toBe(200);
	const issued = (await previewResponse.json()) as { confirmToken: string; operationId: string; fileName: string };
	expect(issued.fileName).toBe("nightly.sqlite");
	expect(issued.confirmToken.startsWith("rv1.database-restore.")).toBe(true);

	const confirmResponse = await app.handle(
		restoreRequest({ fileName: "nightly.sqlite", dryRun: false, confirmToken: issued.confirmToken }),
	);

	expect(confirmResponse.status).toBe(202);
	expect(await confirmResponse.json()).toEqual(restoreResult);

	const replay = await app.handle(restoreRequest({ fileName: "nightly.sqlite", dryRun: false, confirmToken: issued.confirmToken }));
	expect(replay.status).toBe(409);
	expect(await replay.json()).toMatchObject({ code: "maintenance.invalid_token" });
});

test("allows setup restore from a direct loopback request when no setup token is enabled", async () => {
	env.SETUP_TOKEN_ENABLED = "false";
	env.SETUP_TOKEN = "";

	await expect(
		firstRunSetupService.assertRestoreAllowedFromRequest(new Headers({ "x-reelvault-client-ip": "127.0.0.1" }), "127.0.0.1"),
	).resolves.toBeUndefined();
});
