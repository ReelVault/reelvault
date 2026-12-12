import { MetadataProviderConfigurationSchema, MetadataProviderStatusSchema } from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { providerService } from "@/plugins/capabilities/provider.service";

export const providersRoutes = new Elysia({
	prefix: "/providers",
	tags: ["Providers"],
})
	.use(commonModel)
	.use(authMiddleware)
	.guard({ auth: true })
	.get("/", () => providerService.getAll(), {
		response: { ...ROUTE_ERRORS.AUTH, 200: t.Array(MetadataProviderStatusSchema) },
		detail: {
			description: "Retrieve a list of all available metadata providers and their current status (enabled/configured).",
		},
	})
	.get("/configurations", async () => await providerService.getConfigurations(), {
		response: { ...ROUTE_ERRORS.AUTH, 200: t.Array(MetadataProviderConfigurationSchema) },
		detail: {
			description:
				"Retrieve metadata provider configurations (priority and enabled flag) — lets clients pick a provider, e.g. for identify-by-id.",
		},
	});
