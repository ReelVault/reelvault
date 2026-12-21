import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import type { AdminUpdateInstallAllPlan } from "@reelvault/sdk/common";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { auth } from "@/integrations/better-auth/better-auth.config";
import type { AdminAuditRecord } from "@/services/admin/audit/audit-context.types";
import { clearConfirmations } from "@/services/admin/database/maintenance-confirmation.service";
import type { UpdateActionPlan } from "@/services/updates/install/update-preview.service";
import { updateHistoryService } from "@/services/updates/update-history.service";
import { updateInstallService } from "@/services/updates/update-install.service";
import { DomainError } from "@/utils/errors/domain.errors";

import { stubNoProfileSessionLocks } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import { adminUpdateRoutes } from "./admin-update.routes";

const auditEntries: AdminAuditRecord[] = [];
mockModuleWithRealExports("@/services/admin/audit/admin-audit.service", {
	recordAuditSafe: (entry: AdminAuditRecord) => {
		auditEntries.push(entry);
	},
});

const ADMIN_HEADERS = { authorization: "Bearer admin", "content-type": "application/json" };
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminUpdateRoutes);
const stubs: MethodStub[] = [];

const INSTALL_PLAN: UpdateActionPlan = {
	action: "update-install",
	target: "server",
	installType: "archive",
	fromVersion: "1.0.0",
	targetVersion: "1.1.0",
	assetName: "ReelVault-Server-1.1.0-linux-x64.tar.gz",
	assetSize: 2048,
	checksum: "a".repeat(64),
	force: false,
	activeStreams: 0,
};
const ROLLBACK_PLAN: UpdateActionPlan = {
	...INSTALL_PLAN,
	action: "update-rollback",
	targetVersion: "0.9.0",
	assetName: null,
	assetSize: null,
	checksum: null,
};

const INSTALL_ALL_PLAN: AdminUpdateInstallAllPlan = {
	components: {
		server: { fromVersion: "1.0.0", toVersion: "1.1.0" },
		web: { fromVersion: "0.1.0", toVersion: "1.1.0" },
	},
	apiContractVersion: "1.1.0",
	activeStreams: 0,
	force: false,
};

function post(path: string, body: object): Request {
	return new Request(`http://localhost/admin${path}`, {
		method: "POST",
		headers: ADMIN_HEADERS,
		body: JSON.stringify(body),
	});
}

async function preview(path: string, force?: boolean): Promise<{ confirmToken: string; operationId: string }> {
	const response = await app.handle(post(path, { target: "server", dryRun: true, ...(force === undefined ? {} : { force }) }));
	expect(response.status).toBe(200);

	return (await response.json()) as { confirmToken: string; operationId: string };
}

async function previewInstallAll(force?: boolean): Promise<{ confirmToken: string; operationId: string }> {
	const response = await app.handle(post("/update/install", { target: "all", dryRun: true, ...(force === undefined ? {} : { force }) }));
	expect(response.status).toBe(200);

	return (await response.json()) as { confirmToken: string; operationId: string };
}

beforeEach(() => {
	clearConfirmations();
	auditEntries.length = 0;
	stubs.push(
		stubNoProfileSessionLocks(),
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "update-admin",
				name: "update-admin",
				email: "update-admin@example.com",
				emailVerified: true,
				role: "admin" as const,
				banned: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: { id: "session-update-admin" },
		})),
		stubMethod(updateInstallService, "previewInstall", (_target: string, force: boolean) => {
			const plan = { ...INSTALL_PLAN, force };
			return Promise.resolve({ plan, fingerprint: JSON.stringify(plan) });
		}),
		stubMethod(updateInstallService, "previewRollback", (_target: string, force: boolean) => {
			const plan = { ...ROLLBACK_PLAN, force };
			return Promise.resolve({ plan, fingerprint: JSON.stringify(plan) });
		}),
		stubMethod(updateInstallService, "startInstall", () => Promise.resolve({ started: true, target: "server", version: "1.1.0" })),
		stubMethod(updateInstallService, "startRollback", () => ({ started: true, target: "server", version: "0.9.0" })),
		stubMethod(updateInstallService, "previewInstallAll", (force: boolean) => {
			const plan = { ...INSTALL_ALL_PLAN, force };
			return Promise.resolve({ plan, fingerprint: JSON.stringify(plan) });
		}),
		stubMethod(updateInstallService, "startInstallAll", () =>
			Promise.resolve({ started: true, versions: { server: "1.1.0", web: "1.1.0" } }),
		),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	clearConfirmations();
});

afterAll(() => {
	restoreModuleMocks();
});

test("an install preview issues a single-use token that the real action consumes", async () => {
	const token = await preview("/update/install");
	expect(token.confirmToken.startsWith("rv1.update-install.")).toBe(true);

	const response = await app.handle(post("/update/install", { dryRun: false, target: "server", confirmToken: token.confirmToken }));
	expect(response.status).toBe(200);

	const replay = await app.handle(post("/update/install", { dryRun: false, target: "server", confirmToken: token.confirmToken }));
	expect(replay.status).toBe(409);
	expect(await replay.json()).toMatchObject({ code: "maintenance.invalid_token" });
});

test("an install without a token is refused before the action runs", async () => {
	const response = await app.handle(post("/update/install", { dryRun: false, target: "server" }));

	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.confirmation_required" });
});

test("a token from another action is refused", async () => {
	const token = await preview("/update/rollback");

	const response = await app.handle(post("/update/install", { dryRun: false, target: "server", confirmToken: token.confirmToken }));
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.token_state_changed" });
});

test("a token whose state changed between preview and action is refused", async () => {
	const token = await preview("/update/install");

	const response = await app.handle(
		post("/update/install", { dryRun: false, target: "server", confirmToken: token.confirmToken, force: true }),
	);
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.token_state_changed" });
});

test("an expired token is refused", async () => {
	const clock = stubMethod(Date, "now", () => Date.parse("2020-01-01T00:00:00Z"));
	stubs.push(clock);
	const token = await preview("/update/install");
	clock.restore();

	const response = await app.handle(post("/update/install", { dryRun: false, target: "server", confirmToken: token.confirmToken }));
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.invalid_token" });
});

test("a confirmed install audits the planned versions and operation id at request time", async () => {
	const token = await preview("/update/install");
	const response = await app.handle(post("/update/install", { dryRun: false, target: "server", confirmToken: token.confirmToken }));
	expect(response.status).toBe(200);

	expect(auditEntries).toEqual([
		expect.objectContaining({
			action: "update",
			resourceType: "update_install",
			resourceId: "server",
			before: { version: "1.0.0" },
			after: { version: "1.1.0", force: false, operationId: token.operationId },
			context: expect.objectContaining({ actorUserId: "update-admin" }),
		}),
	]);
});

test("a confirmed rollback audits its restore version and forced flag", async () => {
	const token = await preview("/update/rollback", true);
	const response = await app.handle(
		post("/update/rollback", { dryRun: false, target: "server", confirmToken: token.confirmToken, force: true }),
	);
	expect(response.status).toBe(200);

	expect(auditEntries).toEqual([
		expect.objectContaining({
			action: "update",
			resourceType: "update_rollback",
			resourceId: "server",
			before: { version: "1.0.0" },
			after: { version: "0.9.0", force: true, operationId: token.operationId },
		}),
	]);
});

test("the rollback history response carries the linked pre-update backup name", async () => {
	stubs.push(
		stubMethod(updateHistoryService, "list", () =>
			Promise.resolve({
				page: 1,
				limit: 20,
				total: 1,
				totalPages: 1,
				hasMore: false,
				data: [
					{
						id: "run-1",
						action: "install",
						target: "server",
						status: "succeeded",
						fromVersion: "1.0.0",
						toVersion: "1.1.0",
						errorMessage: null,
						actorUserId: "update-admin",
						backupFileName: "reelvault_backup_pre_update.sqlite",
						startedAt: "2026-01-02T03:04:05.000Z",
						finishedAt: "2026-01-02T03:05:05.000Z",
					},
				],
			}),
		),
	);

	const response = await app.handle(new Request("http://localhost/admin/update/history", { headers: ADMIN_HEADERS }));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		data: [{ id: "run-1", backupFileName: "reelvault_backup_pre_update.sqlite" }],
	});
});

test("a combined install token starts the install once and is refused on replay", async () => {
	const token = await previewInstallAll();

	const response = await app.handle(post("/update/install", { target: "all", dryRun: false, confirmToken: token.confirmToken }));
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ started: true, versions: { server: "1.1.0", web: "1.1.0" } });

	const replay = await app.handle(post("/update/install", { target: "all", dryRun: false, confirmToken: token.confirmToken }));
	expect(replay.status).toBe(409);
	expect(await replay.json()).toMatchObject({ code: "maintenance.invalid_token" });
});

test("a combined install without a token is refused before the action runs", async () => {
	const response = await app.handle(post("/update/install", { target: "all", dryRun: false }));

	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.confirmation_required" });
	expect(auditEntries).toEqual([]);
});

test("a single install token is refused by the combined install", async () => {
	const token = await preview("/update/install");

	const response = await app.handle(post("/update/install", { target: "all", dryRun: false, confirmToken: token.confirmToken }));
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.token_state_changed" });
});

test("a combined install token whose state changed between preview and confirm is refused", async () => {
	const token = await previewInstallAll();

	const response = await app.handle(
		post("/update/install", { target: "all", dryRun: false, confirmToken: token.confirmToken, force: true }),
	);
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.token_state_changed" });
});

test("a combined install token is refused for another admin", async () => {
	const token = await previewInstallAll();
	stubs.push(
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "other-admin",
				name: "other-admin",
				email: "other-admin@example.com",
				emailVerified: true,
				role: "admin" as const,
				banned: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: { id: "session-other-admin" },
		})),
	);

	const response = await app.handle(post("/update/install", { target: "all", dryRun: false, confirmToken: token.confirmToken }));
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.token_wrong_actor" });
});

test("an expired combined install token is refused", async () => {
	const clock = stubMethod(Date, "now", () => Date.parse("2020-01-01T00:00:00Z"));
	stubs.push(clock);
	const token = await previewInstallAll();
	clock.restore();

	const response = await app.handle(post("/update/install", { target: "all", dryRun: false, confirmToken: token.confirmToken }));
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.invalid_token" });
});

test("a combined install whose releases speak different API contracts is refused at preview with its code", async () => {
	stubs.push(
		stubMethod(updateInstallService, "previewInstallAll", () =>
			Promise.reject(
				new DomainError("validation", "The server release 1.1.0 and the web release 1.2.0 speak different API contracts", {
					code: "update.contract_mismatch",
					params: { serverContract: "1.1.0", webContract: "1.2.0" },
				}),
			),
		),
	);

	const response = await app.handle(post("/update/install", { target: "all", dryRun: true }));
	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "update.contract_mismatch" });
});

test("a confirmed combined install audits both component versions and the operation id at request time", async () => {
	const token = await previewInstallAll();
	const response = await app.handle(post("/update/install", { target: "all", dryRun: false, confirmToken: token.confirmToken }));
	expect(response.status).toBe(200);

	expect(auditEntries).toEqual([
		expect.objectContaining({
			action: "update",
			resourceType: "update_install_all",
			resourceId: "server+web",
			before: { server: "1.0.0", web: "0.1.0" },
			after: { server: "1.1.0", web: "1.1.0", force: false, operationId: token.operationId },
			context: expect.objectContaining({ actorUserId: "update-admin" }),
		}),
	]);
});
