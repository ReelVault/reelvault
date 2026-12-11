import {
	AdminUpdateCancelResponseSchema,
	AdminUpdateHistoryPageSchema,
	AdminUpdateInstallAllPreviewRequestSchema,
	AdminUpdateInstallAllPreviewResponseSchema,
	AdminUpdateInstallAllRequestSchema,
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
const ConfirmActionBody = t.Object({ ...ActionBody.properties, confirmToken: t.Optional(t.String({ minLength: 1 })) });

type UpdateAction = "update-install" | "update-rollback";
type UpdateTarget = "server" | "web";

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

	return updateInstallService.startRollback(target, actorUserId || null, { force, operationId });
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
		"admin.updateInstall": AdminUpdateInstallResponseSchema,
		"admin.updateInstallAllPreview": AdminUpdateInstallAllPreviewResponseSchema,
		"admin.updateInstallAll": AdminUpdateInstallAllResponseSchema,
		"admin.updateCancel": AdminUpdateCancelResponseSchema,
		"admin.updateHistory": AdminUpdateHistoryPageSchema,
		"admin.maintenancePreview": MaintenancePreviewResponseSchema,
	})
	.get("/status", async ({ user }) => await buildUpdateStatus(false, getPermissions(user)), {
		rateLimit: routeLimit("admin-update-status", 120),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.updateStatus" },
		detail: {
			description:
				"Version and update status for both components: running server and web UI versions, the latest releases on GitHub, whether an update (or rollback) is available per component, the state of a running install job, and the environment the server runs in (container engine, rootless, systemd scope).",
		},
	})
	.post("/check", async ({ user }) => await buildUpdateStatus(true, getPermissions(user)), {
		rateLimit: routeLimit("admin-update-check", 5),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.updateStatus" },
		detail: {
			description: "Force a refresh of both GitHub release checks, bypassing the cache.",
		},
	})
	.post(
		"/install/preview",
		async ({ body, user }) => await previewAction("update-install", body.target, body.force === true, user?.id ?? ""),
		{
			rateLimit: routeLimit("admin-update-install-preview", 10, ADMIN_MAINTENANCE_WINDOW_MS),
			body: ActionBody,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: "admin.maintenancePreview" },
			detail: {
				description:
					"Validate an install of the chosen component and describe it without starting a job or writing history: versions, release archive, checksum, active streams and whether force is set. The returned token confirms this exact state; it expires after two minutes.",
			},
		},
	)
	.post(
		"/install",
		async ({ body, user, actor }) =>
			await confirmedAction({
				action: "update-install",
				target: body.target,
				force: body.force,
				token: body.confirmToken,
				actorUserId: user?.id ?? "",
				context: actor,
			}),
		{
			// Successful starts are rare, but a refused attempt (streams, missing
			// archive, disk space) still counts; three was enough to lock an admin
			// out for ten minutes while fixing the cause.
			rateLimit: routeLimit("admin-update-install", 10, ADMIN_MAINTENANCE_WINDOW_MS),
			body: ConfirmActionBody,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 409: "error.response", 200: "admin.updateInstall" },
			detail: {
				description:
					"Download, verify (SHA256) and install the latest release of the chosen component, then restart (server only — the web UI is live immediately). Only for archive installs — container installs (Docker or Podman) are updated by pulling a new image. Requires the token from `/admin/update/install/preview`; a missing, expired or state-changed token is refused with `maintenance.*`. A server install is refused with `update.blocked_active_streams` while streams play, unless `force` is set.",
			},
		},
	)
	.post("/install-all/preview", async ({ body, user }) => await previewInstallAllAction(body.force === true, user?.id ?? ""), {
		rateLimit: routeLimit("admin-update-install-all-preview", 10, ADMIN_MAINTENANCE_WINDOW_MS),
		body: AdminUpdateInstallAllPreviewRequestSchema,
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: "admin.updateInstallAllPreview" },
		detail: {
			description:
				"Validate a combined install of the server and the web UI and describe it without starting a job or writing history: both components' versions, the API contract the pair will speak, active streams and whether force is set. Both archives must download and verify, and both releases must speak one API contract. The returned token confirms this exact state; it expires after two minutes.",
		},
	})
	.post(
		"/install-all",
		async ({ body, user, actor }) =>
			await confirmedInstallAll({ force: body.force, token: body.confirmToken, actorUserId: user?.id ?? "", context: actor }),
		{
			rateLimit: routeLimit("admin-update-install-all", 10, ADMIN_MAINTENANCE_WINDOW_MS),
			body: AdminUpdateInstallAllRequestSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 409: "error.response", 200: "admin.updateInstallAll" },
			detail: {
				description:
					"Install the server and the web UI together. Both archives are verified before the first file is replaced, the web UI goes live, the server restarts once, and one history run records both versions. Requires the token from `/admin/update/install-all/preview`; a missing, expired or state-changed token is refused with `maintenance.*`, and releases whose API contracts differ are refused with `update.contract_mismatch`. A server restart is refused with `update.blocked_active_streams` while streams play, unless `force` is set.",
			},
		},
	)
	.post(
		"/rollback/preview",
		async ({ body, user }) => await previewAction("update-rollback", body.target, body.force === true, user?.id ?? ""),
		{
			rateLimit: routeLimit("admin-update-rollback-preview", 10, ADMIN_MAINTENANCE_WINDOW_MS),
			body: ActionBody,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: "admin.maintenancePreview" },
			detail: {
				description:
					"Validate a rollback of the chosen component and describe it without swapping files or writing history: the version to restore, install type, active streams and whether force is set. The returned token confirms this exact state; it expires after two minutes.",
			},
		},
	)
	.post(
		"/rollback",
		async ({ body, user, actor }) =>
			await confirmedAction({
				action: "update-rollback",
				target: body.target,
				force: body.force,
				token: body.confirmToken,
				actorUserId: user?.id ?? "",
				context: actor,
			}),
		{
			rateLimit: routeLimit("admin-update-rollback", 3, ADMIN_MAINTENANCE_WINDOW_MS),
			body: ConfirmActionBody,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 409: "error.response", 200: "admin.updateInstall" },
			detail: {
				description:
					"Restore the chosen component from its previous-version backup (server rollback restarts, web rollback is live immediately). Requires the token from `/admin/update/rollback/preview`; a missing, expired or state-changed token is refused with `maintenance.*`. A server rollback is refused while streams play unless `force` is set, as for an install.",
			},
		},
	)
	.post("/cancel", ({ body }) => updateInstallService.cancelInstall(body.target), {
		rateLimit: routeLimit("admin-update-cancel", 10),
		body: TargetBody,
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.updateCancel" },
		detail: {
			description:
				"Cancel a running install of the chosen component while it is still downloading, verifying or extracting. The download stops at once and the run is recorded as cancelled, with no failure. Once files are being replaced the install runs to completion and the request is refused with `update.not_cancellable`.",
		},
	})
	.get("/history", async ({ query }) => await updateHistoryService.list(query), {
		rateLimit: routeLimit("admin-update-history", 120),
		query: PaginationQuerySchema({ maxLimit: 50 }),
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.updateHistory" },
		detail: {
			description: "Installs and rollbacks of the server and the web UI, newest first, with their status and error if they failed.",
		},
	});
