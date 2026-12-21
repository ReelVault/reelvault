import {
	AdminUpdateCancelResponseSchema,
	AdminUpdateHistoryEntrySchema,
	AdminUpdateHistoryPageSchema,
	AdminUpdateInstallAllResponseSchema,
	AdminUpdateInstallResponseSchema,
	AdminUpdateStatusSchema,
	MaintenancePreviewResponseSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { ADMIN_MAINTENANCE_WINDOW_MS } from "@/api/api.constants";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { PaginationQuerySchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { consumeConfirmation, issueConfirmation, verifyConfirmation } from "@/services/admin/database/maintenance-confirmation.service";
import { getPermissions } from "@/services/auth/permissions/permission.service";
import type { UpdateActionPreview } from "@/services/updates/install/update-preview.service";
import { updateHistoryService } from "@/services/updates/update-history.service";
import { updateInstallService } from "@/services/updates/update-install.service";
import { buildUpdateStatus } from "@/services/updates/update-status.service";
import { createLogger } from "@/utils/logging/logger.utils";

const updateRoutesLogger = createLogger("AdminUpdateRoutes");

const TargetBody = t.Object({ target: t.Union([t.Literal("server"), t.Literal("web")]) });
const ActionBody = t.Object({ ...TargetBody.properties, force: t.Optional(t.Boolean()) });
const DRY_RUN_DESCRIPTION =
	"Validate and describe the action with a single-use `confirmToken`, changing nothing; the default. Pass false, with the token, to run it. A token sent without this field (a 1.6 client) also runs it.";
const InstallBody = t.Object({
	target: t.Union([t.Literal("server"), t.Literal("web"), t.Literal("all")], {
		description: "`all` installs the server and the web UI together.",
	}),
	force: t.Optional(t.Boolean()),
	confirmToken: t.Optional(t.String({ minLength: 1 })),
	dryRun: t.Optional(t.Boolean({ description: DRY_RUN_DESCRIPTION })),
});
const RollbackBody = t.Object({
	...ActionBody.properties,
	confirmToken: t.Optional(t.String({ minLength: 1 })),
	dryRun: t.Optional(t.Boolean({ description: DRY_RUN_DESCRIPTION })),
});

type UpdateAction = "update-install" | "update-rollback";
type UpdateTarget = "server" | "web";

/** Additive history field (pre-update backup link) until the SDK contract carries it. */
const UpdateHistoryEntryWithBackupSchema = t.Object(
	{
		...AdminUpdateHistoryEntrySchema.properties,
		backupFileName: t.Nullable(t.String()),
	},
	{ $id: "AdminUpdateHistoryEntry" },
);
const UpdateHistoryPageWithBackupSchema = t.Object(
	{
		...AdminUpdateHistoryPageSchema.properties,
		data: t.Array(UpdateHistoryEntryWithBackupSchema),
	},
	{ $id: "AdminUpdateHistoryPage" },
);

/** The 1.7 contract previews unless `dryRun: false`; a 1.6 apply sends its `confirmToken` with no `dryRun`. */
function isPreviewAction(dryRun: boolean | undefined, confirmToken: string | undefined): boolean {
	return dryRun === true || (dryRun === undefined && confirmToken === undefined);
}

async function previewPlan(action: UpdateAction, target: UpdateTarget, force: boolean): Promise<UpdateActionPreview> {
	if (action === "update-install") return await updateInstallService.previewInstall(target, force);

	return await updateInstallService.previewRollback(target, force);
}

/** The token is single use; the actor and the preview's state bind it to one admin and one plan. */
async function previewAction(action: UpdateAction, target: UpdateTarget, force: boolean, actorUserId: string) {
	const preview = await previewPlan(action, target, force);

	return issueConfirmation({ action, actorUserId, fingerprint: preview.fingerprint, plan: preview.plan });
}

interface ConfirmedActionInput {
	action: UpdateAction;
	target: UpdateTarget;
	force: boolean | undefined;
	token: string | undefined;
	actorUserId: string;
	context: AdminAuditContext;
}

/** Verifies the state-bound token, then consumes it and audits before the action can restart the server. */
async function confirmedAction(input: ConfirmedActionInput) {
	const { action, target, force, token, actorUserId, context } = input;
	const preview = await previewPlan(action, target, force === true);
	const verification = { token, action, actorUserId, fingerprint: preview.fingerprint };
	verifyConfirmation(verification);
	const operationId = consumeConfirmation(verification);

	recordAuditSafe(
		{
			action: "update",
			resourceType: action === "update-install" ? "update_install" : "update_rollback",
			resourceId: target,
			before: { version: preview.plan.fromVersion },
			after: { version: preview.plan.targetVersion, force: force === true, operationId },
			context,
		},
		updateRoutesLogger,
	);

	if (action === "update-install") return await updateInstallService.startInstall(target, actorUserId || null, { force, operationId });

	return await updateInstallService.startRollback(target, actorUserId || null, { force, operationId });
}

/** The combined token's fingerprint covers both components' plans, so it confirms the whole install or none of it. */
async function previewInstallAllAction(force: boolean, actorUserId: string) {
	const preview = await updateInstallService.previewInstallAll(force);

	return issueConfirmation({ action: "update-install-all", actorUserId, fingerprint: preview.fingerprint, plan: preview.plan });
}

interface ConfirmedInstallAllInput {
	force: boolean | undefined;
	token: string | undefined;
	actorUserId: string;
	context: AdminAuditContext;
}

/** Verifies the combined token, consumes it and audits both components before the install starts. */
async function confirmedInstallAll(input: ConfirmedInstallAllInput) {
	const { force, token, actorUserId, context } = input;
	const preview = await updateInstallService.previewInstallAll(force === true);
	const verification = { token, action: "update-install-all" as const, actorUserId, fingerprint: preview.fingerprint };
	verifyConfirmation(verification);
	const operationId = consumeConfirmation(verification);
	const { components } = preview.plan;

	recordAuditSafe(
		{
			action: "update",
			resourceType: "update_install_all",
			resourceId: "server+web",
			before: { server: components.server.fromVersion, web: components.web.fromVersion },
			after: { server: components.server.toVersion, web: components.web.toVersion, force: force === true, operationId },
			context,
		},
		updateRoutesLogger,
	);

	return await updateInstallService.startInstallAll(actorUserId || null, { force, operationId });
}

export const adminUpdateRoutes = adminShell({ prefix: "/update" })
	.model({
		"admin.updateStatus": AdminUpdateStatusSchema,
		"admin.updateCancel": AdminUpdateCancelResponseSchema,
		"admin.updateHistory": UpdateHistoryPageWithBackupSchema,
	})
	.get("/", async ({ user }) => await buildUpdateStatus(false, getPermissions(user)), {
		rateLimit: routeLimit("admin-update-status", 120),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.updateStatus" },
		detail: {
			operationId: "getAdminUpdate",
			summary: "Read the server and web update status",
			description:
				"Version and update status for both components: running server and web UI versions, the latest releases on GitHub, whether an update (or rollback) is available per component, the state of a running install job, and the environment the server runs in (container engine, rootless, systemd scope).",
		},
	})
	.post("/check", async ({ user }) => await buildUpdateStatus(true, getPermissions(user)), {
		rateLimit: routeLimit("admin-update-check", 5),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.updateStatus" },
		detail: {
			operationId: "checkAdminUpdate",
			summary: "Force a refresh of both GitHub release checks, bypassing the cache",
			description: "Force a refresh of both GitHub release checks, bypassing the cache.",
		},
	})
	.post(
		"/install",
		async ({ body, user, actor }) => {
			const actorUserId = user?.id ?? "";
			if (body.target === "all") {
				if (isPreviewAction(body.dryRun, body.confirmToken)) return await previewInstallAllAction(body.force === true, actorUserId);

				return await confirmedInstallAll({ force: body.force, token: body.confirmToken, actorUserId, context: actor });
			}
			if (isPreviewAction(body.dryRun, body.confirmToken))
				return await previewAction("update-install", body.target, body.force === true, actorUserId);

			return await confirmedAction({
				action: "update-install",
				target: body.target,
				force: body.force,
				token: body.confirmToken,
				actorUserId,
				context: actor,
			});
		},
		{
			// Successful starts are rare, but a refused attempt (streams, missing
			// archive, disk space) still counts; three was enough to lock an admin
			// out for ten minutes while fixing the cause.
			rateLimit: routeLimit("admin-update-install", 30, ADMIN_MAINTENANCE_WINDOW_MS),
			body: InstallBody,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN,
				409: "error.response",
				200: t.Union([MaintenancePreviewResponseSchema, AdminUpdateInstallResponseSchema, AdminUpdateInstallAllResponseSchema]),
			},
			detail: {
				operationId: "installUpdate",
				summary: "Install an update",
				description:
					"Install the latest release of the server, the web UI or both (`target: all`). The default dry run validates the install and returns its plan with a single-use `confirmToken`; `dryRun: false` with that token downloads, verifies (SHA256) and installs, then restarts the server when it is part of the install. A 1.6 client sending that token without `dryRun` installs too. Archive installs only; a missing, expired or stale token is refused with a stable code.",
			},
		},
	)
	.post(
		"/rollback",
		async ({ body, user, actor }) => {
			const actorUserId = user?.id ?? "";
			if (isPreviewAction(body.dryRun, body.confirmToken))
				return await previewAction("update-rollback", body.target, body.force === true, actorUserId);

			return await confirmedAction({
				action: "update-rollback",
				target: body.target,
				force: body.force,
				token: body.confirmToken,
				actorUserId,
				context: actor,
			});
		},
		{
			rateLimit: routeLimit("admin-update-rollback", 10, ADMIN_MAINTENANCE_WINDOW_MS),
			body: RollbackBody,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN,
				409: "error.response",
				200: t.Union([MaintenancePreviewResponseSchema, AdminUpdateInstallResponseSchema]),
			},
			detail: {
				operationId: "rollbackUpdate",
				summary: "Roll an update back",
				description:
					"Restore the chosen component from its previous-version backup (server rollback restarts, web rollback is live immediately). The default dry run validates the rollback and returns its plan with a single-use `confirmToken`; `dryRun: false` with that token performs it. A 1.6 client sending that token without `dryRun` performs it too. A missing, expired or stale token is refused with a stable code.",
			},
		},
	)
	.post("/cancel", ({ body }) => updateInstallService.cancelInstall(body.target), {
		rateLimit: routeLimit("admin-update-cancel", 10),
		body: TargetBody,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: "admin.updateCancel" },
		detail: {
			operationId: "cancelAdminUpdate",
			summary: "Cancel a running install of the chosen component while it is still downloading, verifying or extracting",
			description:
				"Cancel a running install of the chosen component while it is still downloading, verifying or extracting. The download stops at once and the run is recorded as cancelled, with no failure. Once files are being replaced the install runs to completion and the request is refused with `update.not_cancellable`.",
		},
	})
	.get("/history", async ({ query }) => await updateHistoryService.list(query), {
		rateLimit: routeLimit("admin-update-history", 120),
		query: PaginationQuerySchema({ maxLimit: 50 }),
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: "admin.updateHistory" },
		detail: {
			operationId: "getAdminUpdateHistory",
			summary: "List update and rollback history",
			description: "Installs and rollbacks of the server and the web UI, newest first, with their status and error if they failed.",
		},
	});
