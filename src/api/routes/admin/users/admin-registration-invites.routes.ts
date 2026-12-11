import { t } from "elysia";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { serverConfig } from "@/config/server/server.config";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import { issueRegistrationInvite } from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";
import { createLogger } from "@/utils/logging/logger.utils";

const inviteAuditLogger = createLogger("AdminRegistrationInvitesRoutes");

const RegistrationInviteSchema = t.Object({
	token: t.String(),
	expiresInHours: t.Integer({ minimum: 1 }),
});

export const adminRegistrationInvitesRoutes = adminShell().post(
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

		return { token: invite.token, expiresInHours };
	},
	{
		rateLimit: routeLimit("admin-registration-invites-create", 10),
		response: { ...ROUTE_ERRORS.ADMIN, 429: "error.response", 200: RegistrationInviteSchema },
		detail: {
			description: "Issue a single-use registration invite for the configured validity period.",
		},
	},
);
