import { Elysia } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel } from "@/api/schemas/common/common.schema";
import { actorContext } from "@/api/utils/audit-context.utils";

/**
 * Shared shell for admin route modules: shared models, session derive,
 * per-route rate-limit macro and the `adminOnly` guard, applied before the
 * module's own routes.
 *
 * A builder rather than a used plugin on purpose: Elysia guard scopes do not
 * propagate through `.use()`, so a plugin carrying the guard would silently
 * drop the adminOnly check. Routes registered on the returned instance inherit
 * it, exactly like the per-file chain it replaces. commonModel stays here (not
 * on admin.routes.ts) because Elysia resolves model-name references per
 * instance at the type level — a parent-only registration is a type error in
 * every module.
 *
 * `actor` is the audit context of the caller, derived once here so a handler
 * passes it to the service instead of rebuilding it on every call. The derive
 * sits after the auth middleware, so `user` is already resolved.
 */
export function adminShell<const Prefix extends string = "">(options?: { prefix?: Prefix; tags?: string[] }) {
	// Every admin module is tagged `Admin`; a caller only names a prefix.
	return new Elysia({ tags: ["Admin"], ...options })
		.use(commonModel)
		.use(authMiddleware)
		.use(rateLimitMiddleware)
		.derive(({ user, request, session }) => ({ actor: actorContext({ user, request, session }) }))
		.guard({ adminOnly: true });
}
