import Elysia from "elysia";
import { API_ROUTER_PREFIX } from "@/api/api.constants";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { requestBodyLimitMiddleware } from "@/api/middleware/http/request-body-limit.middleware";
import { assignOperationIds } from "@/api/utils/operation-id.utils";
import { adminRoutes } from "./admin/admin.routes";
import { v1Routes } from "./v1/v1.routes";

// The API router carries the error middleware and body-size gate so a DomainError
// raised in a route or hook answers with the JSON envelope even when the router
// is reached on its own rather than through the root app.
export const apiRouter = new Elysia({ prefix: API_ROUTER_PREFIX })
	.use(domainErrorsMiddleware)
	.use(requestBodyLimitMiddleware)
	.use(v1Routes)
	.use(adminRoutes);

assignOperationIds(apiRouter);
