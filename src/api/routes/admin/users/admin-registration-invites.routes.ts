import { RegistrationInviteSchema, RegistrationInvitesPageSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { IdParams } from "@/api/schemas/common/route-params.schema";
import { serverConfig } from "@/config/server/server.config";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import {
	issueRegistrationInvite,
	listActiveRegistrationInvites,
	revokeRegistrationInvite,
} from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

const inviteAuditLogger = createLogger("AdminRegistrationInvitesRoutes");

export const adminRegistrationInvitesRoutes = adminShell()
	.get("/registration-invites", async () => await listActiveRegistrationInvites(), {
		rateLimit: routeLimit("admin-registration-invites-list", 60),
		response: { ...ROUTE_ERRORS.ADMIN, 200: RegistrationInvitesPageSchema },
		detail: {
			operationId: "listRegistrationInvites",
			summary: "List the registration invites that can still be used",
			description: "Unused, unexpired invites, oldest first. The token is never returned after it was issued.",
		},
	})
	.delete(
		"/registration-invites/:id",
		async ({ params, actor, set }) => {
			if (!(await revokeRegistrationInvite(params.id))) {
				throw new DomainError("not_found", "Registration invite not found", { code: "auth.registration_invite_not_found" });
			}

			recordAuditSafe({ action: "delete", resourceType: "registration-invite", resourceId: params.id, context: actor }, inviteAuditLogger);

			set.status = 204;

			return null;
		},
		{
			params: IdParams,
			rateLimit: routeLimit("admin-registration-invites-delete", 30),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "revokeRegistrationInvite",
				summary: "Withdraw a registration invite",
				description: "Delete an invite that has not been used. A used or unknown invite answers 404.",
			},
		},
	)
	.post(
		"/registration-invites",
		async ({ actor }) => {
			const invite = await issueRegistrationInvite(Date.now(), actor.actorUserId);
			const expiresInHours = serverConfig.auth.registrationInviteTtlHours;
			recordAuditSafe(
				{
					action: "create",
					resourceType: "registration-invite",
					resourceId: invite.id,
					summary: `Issued a registration invite valid for ${expiresInHours} hour(s)`,
					after: { expiresInHours },
					context: actor,
				},
				inviteAuditLogger,
			);

			return { id: invite.id, token: invite.token, expiresInHours, expiresAt: new Date(invite.expiresAt).toISOString() };
		},
		{
			rateLimit: routeLimit("admin-registration-invites-create", 10),
			response: { ...ROUTE_ERRORS.ADMIN, 429: "error.response", 200: RegistrationInviteSchema },
			detail: {
				operationId: "createRegistrationInvite",
				summary: "Issue a registration invite",
				description: "Issue a single-use registration invite for the configured validity period. The token is shown only in this reply.",
			},
		},
	);
