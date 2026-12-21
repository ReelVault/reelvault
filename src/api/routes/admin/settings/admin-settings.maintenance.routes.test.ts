import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { clearConfirmations } from "@/services/admin/database/maintenance-confirmation.service";
import { clearMaintenanceProgress, getMaintenanceStatus } from "@/services/admin/database/maintenance-progress.publisher";
import { systemSettingsService } from "@/services/admin/settings/system-settings.service";
import { DomainError } from "@/utils/errors/domain.errors";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminSettingsRoutes } from "./admin-settings.routes";

useTestDatabase();

const app = new Elysia().use(domainErrorsMiddleware).use(adminSettingsRoutes);
const stubs: MethodStub[] = [];
const HEADERS = { authorization: "Bearer admin", "content-type": "application/json" };
const PINNED_NOW = 1_800_000_000_000;
const TOKEN_PATTERN = /^rv1\.settings-import\./;
const OPERATION_ID_PATTERN = /^[0-9a-f-]{36}$/;

interface Preview {
	plan: {
		kind: string;
		items: Array<{ key: string; before: unknown; after: unknown; status: string; reason?: string }>;
		changed: number;
		invalid: number;
	};
	confirmToken: string;
	expiresAt: string;
	operationId: string;
}

function post(path: string, body?: unknown): Promise<Response> {
	return app.handle(
		new Request(`http://localhost${path}`, {
			method: "POST",
			headers: HEADERS,
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}),
	);
}

function importBody(settings: Record<string, unknown>) {
	return { format: "reelvault.settings" as const, formatVersion: 1 as const, settings };
}

async function audits() {
	return await databaseFactory.getClient().select().from(schema.adminAuditLogs).all();
}

async function storedSettings() {
	return await databaseFactory.getClient().select().from(schema.systemSettings).all();
}

async function previewImport(settings: Record<string, unknown>): Promise<Preview> {
	const response = await post("/settings/import", importBody(settings));
	expect(response.status).toBe(200);

	return (await response.json()) as Preview;
}

beforeEach(async () => {
	clearConfirmations();
	clearMaintenanceProgress();
	clearRateLimitBuckets();

	await databaseFactory.getClient().insert(schema.users).values({
		id: "admin-1",
		name: "Admin",
		email: "admin@example.com",
		emailVerified: true,
		role: "admin",
	});
	await systemSettingsService.init();
	systemSettingsStore.clearRuntimeValues();
	stubs.push(stubSignedInSession("admin-1", "admin"));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
	clearConfirmations();
	clearMaintenanceProgress();
});

test("settings import preview returns a redacted plan and token without writing", async () => {
	stubs.push(stubMethod(Date, "now", () => PINNED_NOW));

	const response = await post("/settings/import", importBody({ "stream.maxSessions": 8 }));

	expect(response.status).toBe(200);
	const preview = (await response.json()) as Preview;
	expect(preview.plan).toMatchObject({ kind: "import", changed: 1, invalid: 0 });
	expect(preview.plan.items).toMatchObject([{ key: "stream.maxSessions", before: 5, after: 8, status: "changed" }]);
	expect(preview.confirmToken).toMatch(TOKEN_PATTERN);
	expect(preview.expiresAt).toBe(new Date(PINNED_NOW + 300_000).toISOString());
	expect(preview.operationId).toMatch(OPERATION_ID_PATTERN);
	expect(await storedSettings()).toEqual([]);
	expect(await audits()).toEqual([]);
	expect(systemSettingsService.get("stream.maxSessions")).toBe(5);
});

test("settings reset preview lists custom keys as reset and leaves them in place", async () => {
	systemSettingsStore.setRuntimeValue("stream.maxSessions", 8);

	const response = await post("/settings/reset", { keys: ["stream.maxSessions", "stream.maxSessionsPerUser"] });

	expect(response.status).toBe(200);
	const preview = (await response.json()) as Preview;
	expect(preview.plan.items).toMatchObject([
		{ key: "stream.maxSessions", before: 8, after: 5, status: "reset" },
		{ key: "stream.maxSessionsPerUser", before: 3, after: 3, status: "unchanged" },
	]);
	expect(systemSettingsService.get("stream.maxSessions")).toBe(8);
	expect(await storedSettings()).toEqual([]);
});

test("a settings reset preview without a body covers every custom setting", async () => {
	systemSettingsStore.setRuntimeValue("stream.maxSessions", 8);

	const response = await post("/settings/reset");

	expect(response.status).toBe(200);
	const preview = (await response.json()) as Preview;
	expect(preview.plan.items).toContainEqual(expect.objectContaining({ key: "stream.maxSessions", status: "reset" }));
	expect(systemSettingsService.get("stream.maxSessions")).toBe(8);
});

test("a dry-run settings import returns the plan with a confirm token and writes nothing", async () => {
	const response = await post("/settings/import", importBody({ "stream.maxSessions": 8 }));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		plan: { kind: "import", changed: 1, items: [{ key: "stream.maxSessions", before: 5, after: 8, status: "changed" }] },
		confirmToken: expect.any(String),
	});
	expect(await storedSettings()).toEqual([]);
	expect(await audits()).toEqual([]);
});

test("a confirmed import applies only changed settings and reports every progress stage", async () => {
	const preview = await previewImport({ "stream.maxSessions": 8, "stream.maxSessionsPerUser": 3 });
	const broadcast = stubMethod(realtimeService, "broadcastToAdmins", () => undefined);
	stubs.push(broadcast);

	const response = await post("/settings/import", {
		...importBody({ "stream.maxSessionsPerUser": 3, "stream.maxSessions": 8 }),
		confirmToken: preview.confirmToken,
		dryRun: false,
	});

	expect(response.status).toBe(200);
	expect((await response.json()).streaming).toContainEqual(expect.objectContaining({ key: "stream.maxSessions", value: 8 }));
	expect(await storedSettings()).toEqual([expect.objectContaining({ key: "stream.maxSessions", value: "8", lastModifiedBy: "admin-1" })]);
	expect(await audits()).toMatchObject([
		{
			actorUserId: "admin-1",
			action: "update",
			beforeJson: '{"stream.maxSessions":5}',
			afterJson: '{"stream.maxSessions":8}',
		},
	]);

	const stages = broadcast.calls
		.filter(([name]) => name === "maintenance:progress")
		.map((call) => call[1] as { stage: string; operationId: string; completed: boolean });
	expect(stages.map((status) => status.stage)).toEqual([
		"settings.plan",
		"settings.validate",
		"settings.persist",
		"settings.apply_side_effects",
		"settings.completed",
	]);
	expect(stages.map((status) => status.operationId)).toEqual([
		preview.operationId,
		preview.operationId,
		preview.operationId,
		preview.operationId,
		preview.operationId,
	]);
	expect(stages[4]?.completed).toBe(true);
	expect(getMaintenanceStatus(preview.operationId)).toMatchObject({ stage: "settings.completed", completed: true, failed: false });
});

test("a confirmation token is single-use", async () => {
	const preview = await previewImport({ "stream.maxSessions": 8 });
	const body = { ...importBody({ "stream.maxSessions": 8 }), confirmToken: preview.confirmToken, dryRun: false };

	expect((await post("/settings/import", body)).status).toBe(200);
	const replay = await post("/settings/import", body);

	expect(replay.status).toBe(409);
	expect(await replay.json()).toMatchObject({ code: "maintenance.invalid_token" });
	expect(await audits()).toHaveLength(1);
	expect(await storedSettings()).toHaveLength(1);
});

test("an apply without a confirmation token is refused before any write", async () => {
	const response = await post("/settings/import", { ...importBody({ "stream.maxSessions": 8 }), dryRun: false });

	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.confirmation_required" });
	expect(await storedSettings()).toEqual([]);
	expect(await audits()).toEqual([]);
});

test("changing the settings after the preview invalidates the token", async () => {
	const preview = await previewImport({ "stream.maxSessions": 8 });

	const response = await post("/settings/import", {
		...importBody({ "stream.maxSessions": 9 }),
		confirmToken: preview.confirmToken,
		dryRun: false,
	});

	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.token_state_changed" });
	expect(await storedSettings()).toEqual([]);
});

test("a preview token issued to another administrator is refused", async () => {
	const preview = await previewImport({ "stream.maxSessions": 8 });
	stubs.push(stubSignedInSession("admin-2", "admin"));

	const response = await post("/settings/import", {
		...importBody({ "stream.maxSessions": 8 }),
		confirmToken: preview.confirmToken,
		dryRun: false,
	});

	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "maintenance.token_wrong_actor" });
	expect(await storedSettings()).toEqual([]);
});

test("an invalid plan item refuses the whole settings import", async () => {
	const preview = await previewImport({ "stream.maxSessions": 8, "stream.unknown": 1 });

	expect(preview.plan.invalid).toBe(1);
	expect(preview.plan.items).toMatchObject([
		{ key: "stream.maxSessions", status: "changed" },
		{ key: "stream.unknown", status: "invalid", reason: "admin.settings.unknown_key" },
	]);

	const response = await post("/settings/import", {
		...importBody({ "stream.maxSessions": 8, "stream.unknown": 1 }),
		confirmToken: preview.confirmToken,
		dryRun: false,
	});

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "admin.settings.invalid_value" });
	expect(await storedSettings()).toEqual([]);
	expect(await audits()).toEqual([]);
});

test("a settings import never exposes secrets in the plan or the audit trail", async () => {
	const secret = "super-secret-key";
	const targets = JSON.stringify([
		{
			id: "offsite",
			type: "s3",
			endpoint: "https://s3.example.com",
			bucket: "backups",
			region: "eu-central",
			accessKeyId: "AKIAEXAMPLE",
			secretAccessKey: secret,
		},
	]);
	const preview = await previewImport({ "system.database.backupTargets": targets });

	expect(preview.plan.items).toMatchObject([{ key: "system.database.backupTargets", status: "changed" }]);
	expect(JSON.stringify(preview.plan.items)).not.toContain(secret);
	expect(JSON.stringify(preview.plan.items)).toContain("***");

	const response = await post("/settings/import", {
		...importBody({ "system.database.backupTargets": targets }),
		confirmToken: preview.confirmToken,
		dryRun: false,
	});

	expect(response.status).toBe(200);
	const stored = await storedSettings();
	expect(stored).toMatchObject([{ key: "system.database.backupTargets" }]);
	expect(JSON.stringify(stored)).not.toContain(secret);
	expect(JSON.stringify(await audits())).not.toContain(secret);
	expect(JSON.stringify(await audits())).toContain("***");
});

test("a confirmed reset clears only settings the plan marked as reset", async () => {
	systemSettingsStore.setRuntimeValue("stream.maxSessions", 8);
	systemSettingsStore.setRuntimeValue("stream.maxSessionsPerUser", 2);
	const previewResponse = await post("/settings/reset", {
		keys: ["stream.maxSessions", "stream.maxSessionsPerUser", "stream.maxSoftwareTranscodes"],
	});
	expect(previewResponse.status).toBe(200);
	const preview = (await previewResponse.json()) as Preview;

	expect(preview.plan.items).toMatchObject([
		{ key: "stream.maxSessions", status: "reset" },
		{ key: "stream.maxSessionsPerUser", status: "reset" },
		{ key: "stream.maxSoftwareTranscodes", status: "unchanged" },
	]);

	const response = await post("/settings/reset", {
		keys: ["stream.maxSessions", "stream.maxSessionsPerUser", "stream.maxSoftwareTranscodes"],
		confirmToken: preview.confirmToken,
		dryRun: false,
	});

	expect(response.status).toBe(200);
	expect(systemSettingsService.get("stream.maxSessions")).toBe(5);
	expect(systemSettingsService.get("stream.maxSessionsPerUser")).toBe(3);
	expect(await storedSettings()).toEqual([]);
	expect(await audits()).toMatchObject([
		{
			actorUserId: "admin-1",
			action: "delete",
			beforeJson: '{"stream.maxSessions":8,"stream.maxSessionsPerUser":2}',
			afterJson: '{"resetKeys":["stream.maxSessions","stream.maxSessionsPerUser"]}',
		},
	]);
});

test("a failed settings write reports a failed maintenance stage", async () => {
	const preview = await previewImport({ "stream.maxSessions": 8 });
	stubs.push(
		stubMethod(systemSettingsService, "importSettings", () =>
			Promise.reject(new DomainError("internal", "Persistence failed", { code: "internal" })),
		),
	);

	const response = await post("/settings/import", {
		...importBody({ "stream.maxSessions": 8 }),
		confirmToken: preview.confirmToken,
		dryRun: false,
	});

	expect(response.status).toBe(500);
	expect(getMaintenanceStatus(preview.operationId)).toMatchObject({
		stage: "settings.failed",
		completed: false,
		failed: true,
	});
	expect(await storedSettings()).toEqual([]);
});
