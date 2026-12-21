import {
	ContentRatingCatalogSchema,
	CreateProfilePolicySchema,
	DeleteProfilePolicyResponseSchema,
	ProfilePolicyListSchema,
	ProfilePolicyRuleDefinitionListSchema,
	ProfilePolicySchema,
	ProfilePolicyTemplateListSchema,
	UpdateProfilePolicySchema,
} from "@reelvault/sdk/common";
import { Elysia } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { IdParams } from "@/api/schemas/common/route-params.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { profilePoliciesService } from "@/services/admin/access/profile-policies.service";
import { listProfilePolicies } from "@/services/users/profiles/profile-policy.service";

/** The profile policies: every signed-in caller reads them, only an admin changes them. */
export const profilePoliciesRoutes = new Elysia({
	prefix: "/profile-policies",
	tags: ["Profile Policies"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true })
	.get("/", async () => await listProfilePolicies(), {
		response: { ...ROUTE_ERRORS.AUTH, 200: ProfilePolicyListSchema },
		detail: {
			operationId: "listProfilePolicies",
			summary: "List the profile policies",
			description: "Requires a session. The policies an administrator defined, for assigning one to a profile of the caller's account.",
		},
	})
	.get("/rules", () => profilePoliciesService.listRules(), {
		rateLimit: routeLimit("profile-policies-rules", 60),
		response: { ...ROUTE_ERRORS.AUTH, 200: ProfilePolicyRuleDefinitionListSchema },
		detail: {
			operationId: "getProfilePolicyRules",
			summary: "Every rule a policy can set, from core and enabled plugins, with its type and default",
			description: "Every rule a policy can set, from core and enabled plugins, with its type and default.",
		},
	})
	.get("/templates", () => profilePoliciesService.listTemplates(), {
		rateLimit: routeLimit("profile-policies-templates", 60),
		response: { ...ROUTE_ERRORS.AUTH, 200: ProfilePolicyTemplateListSchema },
		detail: {
			operationId: "getProfilePolicyTemplates",
			summary: "Suggested starting points for a new policy (Kids, Teens, ...); nothing enforces them",
			description: "Suggested starting points for a new policy (Kids, Teens, ...); nothing enforces them.",
		},
	})
	.get("/ratings", async () => await profilePoliciesService.getContentRatings(), {
		rateLimit: routeLimit("profile-policies-ratings", 30),
		response: { ...ROUTE_ERRORS.AUTH, 200: ContentRatingCatalogSchema },
		detail: {
			operationId: "getProfilePolicyRatings",
			summary: "Content ratings present in the catalog with title counts, and the rating scales the server can order",
			description: "Content ratings present in the catalog with title counts, and the rating scales the server can order.",
		},
	})
	.post(
		"/",
		async ({ body, user, request, status }) => status(201, await profilePoliciesService.create(body, actorContext({ user, request }))),
		{
			adminOnly: true,
			rateLimit: routeLimit("profile-policies-write", 30),
			body: CreateProfilePolicySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 201: ProfilePolicySchema },
			detail: {
				operationId: "createProfilePolicy",
				summary: "Create a profile policy",
				description: "Create a profile policy. Unknown rule keys and invalid values are refused.",
			},
		},
	)
	.patch(
		"/:id",
		async ({ params, body, user, request }) => await profilePoliciesService.update(params.id, body, actorContext({ user, request })),
		{
			adminOnly: true,
			rateLimit: routeLimit("profile-policies-write", 30),
			params: IdParams,
			body: UpdateProfilePolicySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: ProfilePolicySchema },
			detail: {
				operationId: "updateProfilePolicy",
				summary: "Rename a policy or patch its rules; a rule set to null returns to its default",
				description: "Rename a policy or patch its rules; a rule set to null returns to its default. Applies to its profiles at once.",
			},
		},
	)
	.delete("/:id", async ({ params, user, request }) => await profilePoliciesService.delete(params.id, actorContext({ user, request })), {
		adminOnly: true,
		rateLimit: routeLimit("profile-policies-write", 30),
		params: IdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: DeleteProfilePolicyResponseSchema },
		detail: {
			operationId: "deleteProfilePolicy",
			summary: "Delete a policy",
			description: "Delete a policy. Its profiles become unrestricted; the response says how many.",
		},
	});
