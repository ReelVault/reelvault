import { MetadataProviderConfigurationSchema, ReorderMetadataProvidersSchema } from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { ProviderIdParams } from "@/api/schemas/common/route-params.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { providerService } from "@/plugins/capabilities/provider.service";
import {
	reorderMetadataProviderConfigurations,
	updateMetadataProviderConfiguration,
} from "@/services/admin/metadata/metadata-providers/metadata-providers.service";

export const providersRoutes = new Elysia({
	prefix: "/providers",
	tags: ["Providers"],
})
	.use(commonModel)
	.use(authMiddleware)
	.guard({ auth: true })
	.get("/", async () => await providerService.getConfigurations(), {
		response: { ...ROUTE_ERRORS.AUTH, 200: t.Array(MetadataProviderConfigurationSchema) },
		detail: {
			operationId: "listProviders",
			summary: "List metadata providers",
			description:
				"Retrieve every metadata provider with its status, priority and enabled flag - lets clients pick a provider, e.g. for identify-by-id.",
		},
	})
	.patch(
		"/:providerId",
		async ({ params, body, user, request }) =>
			await updateMetadataProviderConfiguration(params.providerId, body, actorContext({ user, request })),
		{
			adminOnly: true,
			rateLimit: routeLimit("admin-provider-update", 30),
			params: ProviderIdParams,
			body: t.Object({
				priority: t.Optional(t.Integer({ minimum: 0, maximum: 10000 })),
				enabled: t.Optional(t.Boolean()),
			}),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: MetadataProviderConfigurationSchema },
			detail: {
				operationId: "updateProvider",
				summary: "Update metadata provider priority or enabled state",
				description: "Update metadata provider priority or enabled state.",
			},
		},
	)
	.put(
		"/order",
		async ({ body, user, request }) => await reorderMetadataProviderConfigurations(body.providerIds, actorContext({ user, request })),
		{
			adminOnly: true,
			rateLimit: routeLimit("admin-provider-order", 30),
			body: ReorderMetadataProvidersSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: t.Array(MetadataProviderConfigurationSchema) },
			detail: {
				operationId: "putProvidersOrder",
				summary: "Reorder metadata providers by priority (first = highest priority)",
				description: "Reorder metadata providers by priority (first = highest priority).",
			},
		},
	);
