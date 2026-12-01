import {
	ContentRatingCatalogSchema,
	CreateProfilePolicySchema,
	ProfilePolicyListSchema,
	ProfilePolicyRuleDefinitionListSchema,
	ProfilePolicySchema,
	ProfilePolicyTemplateListSchema,
	UpdateProfilePolicySchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { IdParams } from "@/api/schemas/route-params.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { profilePoliciesService } from "@/services/admin/profile-policies.service";
import { adminShell } from "./admin-shell.routes";

export const adminProfilePoliciesRoutes = adminShell({ tags: ["Admin"] })
	.get("/profile-policies", async () => await profilePoliciesService.list(), {
		rateLimit: routeLimit("admin-profile-policies-list", 60),
		response: { ...ROUTE_ERRORS.ADMIN, 200: ProfilePolicyListSchema },
		detail: { description: "List profile policies with the rules each one changes and how many profiles use it." },
	})
	.get("/profile-policies/rules", () => profilePoliciesService.listRules(), {
		rateLimit: routeLimit("admin-profile-policies-rules", 60),
		response: { ...ROUTE_ERRORS.ADMIN, 200: ProfilePolicyRuleDefinitionListSchema },
		detail: { description: "Every rule a policy can set, from core and enabled plugins, with its type and default." },
	})
	.get("/profile-policies/templates", () => profilePoliciesService.listTemplates(), {
		rateLimit: routeLimit("admin-profile-policies-templates", 60),
		response: { ...ROUTE_ERRORS.ADMIN, 200: ProfilePolicyTemplateListSchema },
		detail: { description: "Suggested starting points for a new policy (Kids, Teens, ...); nothing enforces them." },
	})
	.get("/profile-policies/ratings", async () => await profilePoliciesService.getContentRatings(), {
		rateLimit: routeLimit("admin-profile-policies-ratings", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: ContentRatingCatalogSchema },
		detail: { description: "Content ratings present in the catalog with title counts, and the rating scales the server can order." },
	})
	.post(
		"/profile-policies",
		async ({ body, user, request, status }) => status(201, await profilePoliciesService.create(body, actorContext({ user, request }))),
		{
			rateLimit: routeLimit("admin-profile-policies-write", 30),
			body: CreateProfilePolicySchema,
			response: { ...ROUTE_ERRORS.ADMIN, 201: ProfilePolicySchema },
			detail: { description: "Create a profile policy. Unknown rule keys and invalid values are refused." },
		},
	)
	.patch(
		"/profile-policies/:id",
		async ({ params, body, user, request }) => await profilePoliciesService.update(params.id, body, actorContext({ user, request })),
		{
			rateLimit: routeLimit("admin-profile-policies-write", 30),
			params: IdParams,
			body: UpdateProfilePolicySchema,
			response: { ...ROUTE_ERRORS.ADMIN, 200: ProfilePolicySchema },
			detail: {
				description: "Rename a policy or patch its rules; a rule set to null returns to its default. Applies to its profiles at once.",
			},
		},
	)
	.delete(
		"/profile-policies/:id",
		async ({ params, user, request }) => await profilePoliciesService.delete(params.id, actorContext({ user, request })),
		{
			rateLimit: routeLimit("admin-profile-policies-write", 30),
			params: IdParams,
			response: { ...ROUTE_ERRORS.ADMIN, 200: t.Object({ success: t.Boolean(), releasedProfiles: t.Integer({ minimum: 0 }) }) },
			detail: { description: "Delete a policy. Its profiles become unrestricted; the response says how many." },
		},
	);
