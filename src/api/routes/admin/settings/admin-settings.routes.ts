import { createHash } from "node:crypto";

import {
	ImportSystemSettingsSchema,
	MaintenancePreviewResponseSchema,
	type ResetSystemSettings,
	ResetSystemSettingsSchema,
	type SettingsChangePlan,
	SettingsChangePlanSchema,
	SystemSettingsExportSchema,
	type SystemSettingsGrouped,
	SystemSettingsGroupedSchema,
	UpdateSystemSettingsSchema,
} from "@reelvault/sdk/common";
import type { Static } from "@sinclair/typebox";
import { t } from "elysia";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { consumeConfirmation, issueConfirmation, verifyConfirmation } from "@/services/admin/database/maintenance-confirmation.service";
import { publishMaintenanceProgress } from "@/services/admin/database/maintenance-progress.publisher";
import { buildSettingsChangePlan, type SettingsChangePlanInput } from "@/services/admin/settings/settings-change-plan.builder";
import { acknowledgeSettingsResetNotice, readSettingsResetNotice } from "@/services/admin/settings/settings-reset-notice.service";
import { systemSettingsService } from "@/services/admin/settings/system-settings.service";
import { assertUserId, DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

const SettingsResetNoticeSchema = t.Object({
	resetKeys: t.Array(t.String()),
	detectedAt: t.String(),
});

const ConfirmationFieldsSchema = t.Object({
	confirmToken: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
	dryRun: t.Optional(t.Boolean()),
});

const ImportSettingsBodySchema = t.Composite([ImportSystemSettingsSchema, ConfirmationFieldsSchema]);
const ResetSettingsBodySchema = t.Composite([ResetSystemSettingsSchema, ConfirmationFieldsSchema]);

type ImportSettingsBody = Static<typeof ImportSettingsBodySchema>;

/** Sorts object keys at every level so key order in the request never changes a fingerprint. */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	if (isRecord(value)) {
		const keys = Object.keys(value).toSorted();

		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
	}
	if (value === undefined) return "null";

	return JSON.stringify(value);
}

/** `confirmToken` and `dryRun` steer the request; the rest is the exact body the preview fingerprinted. */
function fingerprintBody(body: object): string {
	return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

/** An empty `keys` array means "all settings", matching the existing reset apply. */
function resetPlanInput(body: ResetSystemSettings | undefined): SettingsChangePlanInput {
	const keys = body?.keys;

	return keys && keys.length > 0 ? { kind: "reset", keys } : { kind: "reset" };
}

function changedKeysOf(plan: SettingsChangePlan): string[] {
	return plan.items.flatMap((item) => (item.status === "changed" || item.status === "reset" ? [item.key] : []));
}

function pickSettings(settings: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
	const picked: Record<string, unknown> = {};
	for (const key of keys) {
		const value = settings[key];
		if (value !== undefined) picked[key] = value;
	}

	return picked;
}

interface ApplySettingsInput {
	readonly action: "settings-import" | "settings-reset";
	readonly planInput: SettingsChangePlanInput;
	readonly payload: object;
	readonly confirmToken: string | undefined;
	readonly dryRun: boolean | undefined;
	readonly actorUserId: string;
	readonly write: (keys: readonly string[]) => Promise<SystemSettingsGrouped>;
}

async function applySettings(input: ApplySettingsInput) {
	const { action, planInput, payload, confirmToken, dryRun, actorUserId, write } = input;
	const fingerprint = fingerprintBody(payload);

	// A dry run explains the change and hands back the single-use token that applies it; nothing is written or audited.
	if (dryRun !== false) return issueConfirmation({ action, actorUserId, fingerprint, plan: await buildSettingsChangePlan(planInput) });

	const confirmation = { token: confirmToken, action, actorUserId, fingerprint };
	// Read-only check before planning: a stale token must not spend work on a doomed apply.
	verifyConfirmation(confirmation);

	const plan = await buildSettingsChangePlan(planInput);
	if (plan.invalid > 0) {
		throw new DomainError("validation", "Settings contain invalid values", {
			code: "admin.settings.invalid_value",
			params: { count: plan.invalid },
		});
	}

	const keys = changedKeysOf(plan);
	// Single-use: the token dies just before the first persistence attempt.
	const operationId = consumeConfirmation(confirmation);
	const progress = (stage: string, message?: string, flags?: { completed?: boolean; failed?: boolean }): void => {
		publishMaintenanceProgress({
			operationId,
			action,
			stage,
			...(message ? { message } : {}),
			...flags,
		});
	};

	progress("settings.plan", `${plan.changed} setting(s) to change`);
	progress("settings.validate", `${plan.invalid} invalid setting(s)`);
	progress("settings.persist", `${keys.length} setting(s) to persist`);

	try {
		if (keys.length > 0) await write(keys);
		progress("settings.apply_side_effects");
		progress("settings.completed", undefined, { completed: true });

		return await systemSettingsService.getAll();
	} catch (error) {
		progress("settings.failed", undefined, { failed: true });
		throw error;
	}
}

function importWrite(payload: ImportSettingsBody, context: AdminAuditContext) {
	return async (keys: readonly string[]): Promise<SystemSettingsGrouped> =>
		await systemSettingsService.importSettings({ ...payload, settings: pickSettings(payload.settings, keys) }, context);
}

function resetWrite(context: AdminAuditContext) {
	return async (keys: readonly string[]): Promise<SystemSettingsGrouped> => await systemSettingsService.resetSettings([...keys], context);
}

export const adminSettingsRoutes = adminShell()
	.model({
		"admin.settingsResetNotice": SettingsResetNoticeSchema,
		"admin.systemSettings": SystemSettingsGroupedSchema,
		"admin.updateSystemSettings": UpdateSystemSettingsSchema,
		"admin.resetSystemSettings": ResetSystemSettingsSchema,
		"admin.systemSettingsExport": SystemSettingsExportSchema,
		"admin.importSystemSettings": ImportSystemSettingsSchema,
		"admin.settingsChangePlan": SettingsChangePlanSchema,
		"admin.maintenancePreview": MaintenancePreviewResponseSchema,
	})
	.get("/settings", async () => await systemSettingsService.getAll(), {
		rateLimit: routeLimit("admin-settings-get", 60),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.systemSettings" },
		detail: {
			operationId: "listAdminSettings",
			summary: "Retrieve all dynamic system settings grouped by domain",
			description: "Retrieve all dynamic system settings grouped by domain.",
		},
	})
	.patch("/settings", async ({ body, actor }) => await systemSettingsService.updateSettings(body, actor), {
		rateLimit: routeLimit("admin-settings-update", 30),
		body: "admin.updateSystemSettings",
		response: {
			...ROUTE_ERRORS.VALIDATED_ADMIN,
			200: "admin.systemSettings",
		},
		detail: {
			operationId: "updateAdminSettings",
			summary: "Update one or more dynamic system settings in real time",
			description: "Update one or more dynamic system settings in real time.",
		},
	})
	.get(
		"/settings/reset-notice",
		async () => {
			const notice = await readSettingsResetNotice();
			if (!notice) {
				throw new DomainError("not_found", "No unacknowledged settings reset notice", {
					code: "entity.not_found",
					params: { entityType: "settings_reset_notice" },
				});
			}

			return notice;
		},
		{
			rateLimit: routeLimit("admin-settings-reset-notice-get", 30),
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.settingsResetNotice" },
			detail: {
				operationId: "getAdminSettingsResetNotice",
				summary: "Read the one-time notice listing settings reset after a rollback",
				description:
					"Read the one-time notice listing settings stored by a newer version that this server could not parse and fell back to defaults. Answers 404 once acknowledged or when there is none.",
			},
		},
	)
	.delete(
		"/settings/reset-notice",
		async () => {
			const existed = await acknowledgeSettingsResetNotice();
			if (!existed) {
				throw new DomainError("not_found", "No unacknowledged settings reset notice", {
					code: "entity.not_found",
					params: { entityType: "settings_reset_notice" },
				});
			}

			return { success: true };
		},
		{
			rateLimit: routeLimit("admin-settings-reset-notice-ack", 30),
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: t.Object({ success: t.Boolean() }) },
			detail: {
				operationId: "deleteAdminSettingsResetNotice",
				summary: "Acknowledge the settings reset notice",
				description: "Acknowledge the one-time settings reset notice so it is not shown again.",
			},
		},
	)
	.get("/settings/export", async () => await systemSettingsService.exportSettings(), {
		rateLimit: routeLimit("admin-settings-export", 10),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.systemSettingsExport" },
		detail: {
			operationId: "getAdminSettingsExport",
			summary: "Export the current value of every dynamic system setting as a versioned JSON document",
			description: "Export the current value of every dynamic system setting as a versioned JSON document.",
		},
	})
	.post(
		"/settings/import",
		async ({ body, user, actor }) => {
			assertUserId(user?.id);
			const { confirmToken, dryRun, ...payload } = body;

			return await applySettings({
				action: "settings-import",
				planInput: { kind: "import", settings: body.settings },
				payload,
				confirmToken,
				dryRun,
				actorUserId: user.id,
				write: importWrite(body, actor),
			});
		},
		{
			rateLimit: routeLimit("admin-settings-import", 10),
			body: ImportSettingsBodySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN,
				409: "error.response",
				200: t.Union([MaintenancePreviewResponseSchema, SystemSettingsGroupedSchema]),
			},
			detail: {
				operationId: "importAdminSettings",
				summary: "Import a settings export",
				description:
					"Import a settings export. The default dry run returns the change plan with a single-use `confirmToken` and writes nothing; `dryRun: false` with that token applies only the changed settings, once.",
			},
		},
	)
	.post(
		"/settings/reset",
		async ({ body, user, actor }) => {
			assertUserId(user?.id);
			const { confirmToken, dryRun, ...payload } = body ?? {};

			return await applySettings({
				action: "settings-reset",
				planInput: resetPlanInput(body ?? undefined),
				payload,
				confirmToken,
				dryRun,
				actorUserId: user.id,
				write: resetWrite(actor),
			});
		},
		{
			rateLimit: routeLimit("admin-settings-reset", 10),
			body: t.Optional(ResetSettingsBodySchema),
			response: {
				400: "error.response",
				...ROUTE_ERRORS.ADMIN,
				409: "error.response",
				200: t.Union([MaintenancePreviewResponseSchema, SystemSettingsGroupedSchema]),
			},
			detail: {
				operationId: "resetAdminSettings",
				summary: "Reset specified settings or all settings to factory defaults",
				description:
					"Reset specified settings or all settings to factory defaults. The default dry run returns the change plan with a single-use `confirmToken` and writes nothing; `dryRun: false` with that token applies only the reset settings, once.",
			},
		},
	);
