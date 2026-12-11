import { BootstrapResponseSchema } from "@reelvault/sdk/common";
import { Elysia } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { buildBootstrap } from "@/services/auth/bootstrap/bootstrap.service";

export const bootstrapRoutes = new Elysia({
	prefix: "/bootstrap",
	tags: ["Bootstrap"],
})
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.get("/", async ({ user, profile }) => await buildBootstrap(user, profile), {
		rateLimit: routeLimit("bootstrap", 120),
		response: { 200: BootstrapResponseSchema },
		detail: {
			description:
				"Public: server version and capabilities, first-run setup state, the signed-in session with its permissions, navigation and effective preferences. Anonymous requests get a full payload with a null session.",
		},
	});
