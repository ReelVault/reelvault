import { SERVER_INCLUDES, ServerCapabilitiesSchema, ServerInfoSchema } from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel } from "@/api/schemas/common/common.schema";
import { serverStateService } from "@/services/server/server-state.service";
import { splitCommaList } from "@/utils/array/array.utils";

export const serverRoutes = new Elysia({ prefix: "/server", tags: ["Server"] })
	.use(commonModel)
	.use(rateLimitMiddleware)
	.get("", async ({ query }) => await serverStateService.getServerInfo(new Set(splitCommaList(query.include ?? ""))), {
		rateLimit: routeLimit("server", 120),
		query: t.Object({
			include: t.Optional(
				t.String({
					maxLength: 64,
					description: `Comma-separated opt-in additions to the core. Supported: ${SERVER_INCLUDES.join(", ")}. Off by default.`,
				}),
			),
		}),
		response: { 400: "error.response", 429: "error.response", 200: ServerInfoSchema },
		detail: {
			security: [],
			operationId: "getServer",
			summary: "Read the server state",
			description:
				"Public, needs no session. Core: `version`, `apiContractVersion`, `minWebVersion`, `status`. The core is frozen; `include=capabilities` adds `capabilities`.",
		},
	})
	.get("/capabilities", () => serverStateService.getServerCapabilities(), {
		rateLimit: routeLimit("server-capabilities", 120),
		response: { 429: "error.response", 200: ServerCapabilitiesSchema },
		detail: {
			security: [],
			operationId: "getServerCapabilities",
			summary: "Read the optional features switched on",
			description: "Public, needs no session. Which optional server features (trickplay, downloads) are switched on.",
		},
	});
