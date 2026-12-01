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
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import type { AdminAuditContext } from "@/services/admin/audit-context.types";
import { consumeConfirmation, issueConfirmation, verifyConfirmation } from "@/services/admin/maintenance-confirmation.service";
import { publishMaintenanceProgress } from "@/services/admin/maintenance-progress.publisher";
import { buildSettingsChangePlan, type SettingsChangePlanInput } from "@/services/admin/settings-change-plan.builder";
import { systemSettingsService } from "@/services/admin/system-settings.service";
import { assertUserId, DomainError } from "@/utils/domain.errors";
import { isRecord } from "@/utils/type.utils";
import { adminShell } from "./admin-shell.routes";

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

async function applySettings(input: ApplySettingsInput): Promise<SettingsChangePlan | SystemSettingsGrouped> {
	const { action, planInput, payload, confirmToken, dryRun, actorUserId, write } = input;
	const fingerprint = fingerprintBody(payload);

	// A dry run only explains the change; no token, write, audit or event is needed.
	if (dryRun !== false) return await buildSettingsChangePlan(planInput);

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

export const adminSettingsRoutes = adminShell({ tags: ["Admin"] })
	.model({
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
			description: "Retrieve all dynamic system settings grouped by domain.",
		},
	})
	.patch(
		"/settings",
		async ({ body, user, request }) => await systemSettingsService.updateSettings(body, actorContext({ user, request })),
		{
			rateLimit: routeLimit("admin-settings-update", 30),
			body: "admin.updateSystemSettings",
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN,
				200: "admin.systemSettings",
			},
			detail: {
				description: "Update one or more dynamic system settings in real time.",
			},
		},
	)
	.get("/settings/export", async () => await systemSettingsService.exportSettings(), {
		rateLimit: routeLimit("admin-settings-export", 10),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.systemSettingsExport" },
		detail: {
			description: "Export the current value of every dynamic system setting as a versioned JSON document.",
		},
	})
	.post(
		"/settings/import/preview",
		async ({ body, user }) => {
			assertUserId(user?.id);

			return issueConfirmation({
				action: "settings-import",
				actorUserId: user.id,
				fingerprint: fingerprintBody(body),
				plan: await buildSettingsChangePlan({ kind: "import", settings: body.settings }),
			});
		},
		{
			rateLimit: routeLimit("admin-settings-import-preview", 10),
			body: ImportSystemSettingsSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: "admin.maintenancePreview" },
			detail: {
				description: "Preview an import as a read-only change plan with a single-use confirmation token. Nothing is written or audited.",
			},
		},
	)
	.post(
		"/settings/import",
		async ({ body, user, request }) => {
			assertUserId(user?.id);
			const { confirmToken, dryRun, ...payload } = body;
			const context = actorContext({ user, request });

			return await applySettings({
				action: "settings-import",
				planInput: { kind: "import", settings: body.settings },
				payload,
				confirmToken,
				dryRun,
				actorUserId: user.id,
				write: importWrite(body, context),
			});
		},
		{
			rateLimit: routeLimit("admin-settings-import", 10),
			body: ImportSettingsBodySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN,
				409: "error.response",
				200: t.Union([SettingsChangePlanSchema, SystemSettingsGroupedSchema]),
			},
			detail: {
				description:
					"Import a settings export. The default dry run returns the change plan; dryRun: false with the preview's confirmToken applies only the changed settings, once.",
			},
		},
	)
	.post(
		"/settings/reset/preview",
		async ({ body, user }) => {
			assertUserId(user?.id);

			return issueConfirmation({
				action: "settings-reset",
				actorUserId: user.id,
				fingerprint: fingerprintBody(body ?? {}),
				plan: await buildSettingsChangePlan(resetPlanInput(body ?? undefined)),
			});
		},
		{
			rateLimit: routeLimit("admin-settings-reset-preview", 10),
			body: t.Optional(ResetSystemSettingsSchema),
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: "admin.maintenancePreview" },
			detail: {
				description:
					"Preview a settings reset as a read-only change plan with a single-use confirmation token. Nothing is written or audited.",
			},
		},
	)
	.post(
		"/settings/reset",
		async ({ body, user, request }) => {
			assertUserId(user?.id);
			const { confirmToken, dryRun, ...payload } = body ?? {};
			const context = actorContext({ user, request });

			return await applySettings({
				action: "settings-reset",
				planInput: resetPlanInput(body ?? undefined),
				payload,
				confirmToken,
				dryRun,
				actorUserId: user.id,
				write: resetWrite(context),
			});
		},
		{
			rateLimit: routeLimit("admin-settings-reset", 10),
			body: t.Optional(ResetSettingsBodySchema),
			response: {
				...ROUTE_ERRORS.ADMIN,
				409: "error.response",
				200: t.Union([SettingsChangePlanSchema, SystemSettingsGroupedSchema]),
			},
			detail: {
				description:
					"Reset specified settings or all settings to factory defaults. The default dry run returns the change plan; dryRun: false with the preview's confirmToken applies only the reset settings, once.",
			},
		},
	);
