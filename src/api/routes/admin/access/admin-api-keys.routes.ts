import {
	ApiKeyCreatedSchema,
	ApiKeyListSchema,
	ApiKeySchema,
	CreateApiKeyRequestSchema,
	UpdateApiKeyRequestSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { requireAdmin } from "@/api/middleware/auth/auth.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { IdParams } from "@/api/schemas/common/route-params.schema";
import { apiKeysService } from "@/services/admin/access/api-keys.service";

export const adminApiKeysRoutes = adminShell()
	.get("/api-keys", async () => await apiKeysService.list(), {
		rateLimit: routeLimit("admin-api-keys-list", 60),
		response: { ...ROUTE_ERRORS.ADMIN, 200: ApiKeyListSchema },
		detail: {
			operationId: "listAdminApiKeys",
			summary: "List machine integration API keys (secrets are never returned — only prefixes)",
			description: "List machine integration API keys (secrets are never returned — only prefixes).",
		},
	})
	.post(
		"/api-keys",
		async ({ body, user, actor, status, apiKey }) => {
			requireAdmin(user, apiKey);

			return status(
				201,
				await apiKeysService.create(
					{
						name: body.name,
						scope: body.scope,
						expiresAtDays: body.expiresAtDays,
						creatorUserId: user.id,
					},
					actor,
				),
			);
		},
		{
			rateLimit: routeLimit("admin-api-keys-create", 10),
			body: CreateApiKeyRequestSchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 201: ApiKeyCreatedSchema },
			detail: {
				operationId: "createAdminApiKey",
				summary: "Create an API key",
				description: "Create an API key. The raw secret is returned exactly once and never persisted in clear text.",
			},
		},
	)
	.patch("/api-keys/:id", async ({ params, body, actor }) => await apiKeysService.update(params.id, body, actor), {
		rateLimit: routeLimit("admin-api-keys-update", 30),
		params: IdParams,
		body: UpdateApiKeyRequestSchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: ApiKeySchema },
		detail: {
			operationId: "updateAdminApiKey",
			summary: "Rename an API key or change its expiry",
			description: "Rename an API key or change its expiry. The secret does not change; rotate the key for a new one.",
		},
	})
	.post("/api-keys/:id/rotate", async ({ params, actor }) => await apiKeysService.rotate(params.id, actor), {
		rateLimit: routeLimit("admin-api-keys-rotate", 10),
		params: IdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 404: "error.response", 409: "error.response", 200: ApiKeyCreatedSchema },
		detail: {
			operationId: "rotateAdminApiKey",
			summary: "Replace an API key's secret",
			description:
				"Replace an API key's secret. The new secret is returned exactly once and the old one stops working at once. When another rotation lands first, the request is refused with api_key.rotation_conflict instead of returning a replaced secret. Rotating an expired key is refused with api_key.expired until its expiry is extended.",
		},
	})
	.delete(
		"/api-keys/:id",
		async ({ params, actor, set }) => {
			await apiKeysService.revoke(params.id, actor);

			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("admin-api-keys-revoke", 30),
			params: IdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 204: t.Null() },
			detail: {
				operationId: "deleteAdminApiKey",
				summary: "Revoke an API key immediately",
				description: "Revoke an API key immediately.",
			},
		},
	);
