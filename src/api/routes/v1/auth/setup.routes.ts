import {
	AdminDatabaseRestoreWithManifestSchema,
	RegisterResponseSchema,
	SetupAdminRequestSchema,
	SetupStateSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { ACCOUNT_SECURITY_WINDOW_MS } from "@/api/api.constants";
import { assertAuthRequestOrigin } from "@/api/middleware/auth/auth-origin.guard";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { confirmedRestorePreviewSchema, restoreConfirmBody } from "@/api/schemas/database/restore.schema";
import { processDatabaseRestoreRequest } from "@/services/admin/database/database-restore-request.service";
import { firstRunSetupService } from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";
import { serverStateService } from "@/services/server/server-state.service";
import { rewriteCookieDomain } from "@/utils/http/cookie-domain.utils";

const SETUP_ACTOR = "setup";

const SetupStateWithLanEndpointsSchema = t.Object(
	{
		...SetupStateSchema.properties,
		lanEndpoints: t.Optional(
			t.Array(
				t.Object({
					url: t.String(),
					address: t.String(),
					family: t.Union([t.Literal("IPv4"), t.Literal("IPv6")]),
					interface: t.String(),
					label: t.String(),
				}),
			),
		),
	},
	{ $id: "SetupStateWithLanEndpoints" },
);

export const setupRoutes = new Elysia({
	prefix: "/setup",
	tags: ["Setup"],
})
	.use(commonModel)
	.use(rateLimitMiddleware)
	.onBeforeHandle(({ request }) => assertAuthRequestOrigin(request))
	.model({
		"setup.admin.body": SetupAdminRequestSchema,
		"setup.admin.response": RegisterResponseSchema,
	})
	.use(authMiddleware)
	.get("", async ({ user, profile }) => await serverStateService.getSetupState(user, profile), {
		response: {
			200: SetupStateWithLanEndpointsSchema,
			429: "error.response",
		},
		detail: {
			security: [],
			operationId: "getSetup",
			summary: "Read the first-run setup state",
			description:
				"Public, needs no session. `required` says whether the first administrator still has to be created, `tokenRequired` whether `POST /setup` expects `x-setup-token`, and `next` names the screen this caller should open (`setup`, `login`, `profiles` or `app`). The LAN fields (`lanAddresses` and the labeled `lanEndpoints` covering every non-loopback IPv4 and IPv6 interface) appear only while setup is required and no public URL is set.",
		},
	})
	.post(
		"",
		async ({ body, request, server }) =>
			rewriteCookieDomain(
				await firstRunSetupService.createAdminFromRequest(body, request.headers, server?.requestIP(request)?.address),
				request.headers.get("origin"),
				request.headers.get("host"),
			),
		{
			body: "setup.admin.body",
			// The setup token is the only credential — throttle guessing.
			rateLimit: routeLimit("setup:create-admin", 10, ACCOUNT_SECURITY_WINDOW_MS),
			response: {
				200: "setup.admin.response",
				400: "error.response",
				403: "error.response",
				409: "error.response",
				429: "error.response",
			},
			detail: {
				operationId: "createSetup",
				summary: "Create the first administrator",
				security: [],
				description:
					"Create the first administrator. Requires the x-setup-token header when SETUP_TOKEN_ENABLED=true; without a setup token the request must come from a loopback address.",
			},
		},
	)
	.post(
		"/restore",
		async ({ body, request, server, status }) => {
			// awaits: sequential — the setup credential/loopback guard must pass before any backup is inspected
			await firstRunSetupService.assertRestoreAllowedFromRequest(request.headers, server?.requestIP(request)?.address);
			const result = await processDatabaseRestoreRequest({
				fileName: body.fileName,
				force: body.force,
				pathRemap: body.pathRemap,
				dryRun: body.dryRun,
				confirmToken: body.confirmToken,
				actorUserId: SETUP_ACTOR,
				auditContext: { actorUserId: SETUP_ACTOR, headers: request.headers },
				signal: request.signal,
				origin: "setup",
			});
			if (result.preview) return result.body;

			return status(202, result.body);
		},
		{
			rateLimit: routeLimit("setup:restore", 10, ACCOUNT_SECURITY_WINDOW_MS),
			body: restoreConfirmBody,
			response: {
				...ROUTE_ERRORS.VALIDATED_LIMITED,
				403: "error.response",
				202: AdminDatabaseRestoreWithManifestSchema,
				200: confirmedRestorePreviewSchema,
				409: "error.response",
				404: "error.response",
			},
			detail: {
				security: [],
				operationId: "restoreSetup",
				summary: "Restore a database backup before first-run setup",
				description:
					"Restore an existing SQLite backup from the backups folder on a clean install before an administrator exists, skipping the first-run setup wizard after the restart. The default call is a dry run that validates the backup and returns a plan with a single-use confirmToken; pass dryRun: false with that token to queue the restore (202). Requires the x-setup-token header when SETUP_TOKEN_ENABLED=true, otherwise a loopback request; only while setup is still required.",
			},
		},
	);
