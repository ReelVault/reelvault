import Elysia from "elysia";
import { markCompatSessionReuse } from "@/api/middleware/auth/auth.middleware";
import { markCompatRateLimitReuse } from "@/api/middleware/http/rate-limit.middleware";
import { getSearchParams } from "@/utils/http/http.utils";
import { type Dispatch, lazyRequestParts, reportUse, targetRequest, withDeprecation } from "./api-1-6.utils";
import { ACCOUNT_REWRITES } from "./api-1-6-account.definitions";
import { ADMIN_REWRITES } from "./api-1-6-admin.definitions";
import { composeBootstrap } from "./api-1-6-bootstrap.utils";
import { CONTENT_REWRITES } from "./api-1-6-content.definitions";
import { EXT_REWRITES } from "./api-1-6-ext.definitions";
import { ME_REWRITES } from "./api-1-6-me.definitions";
import { SYSTEM_REWRITES } from "./api-1-6-system.definitions";
import { TITLE_REWRITES } from "./api-1-6-title.definitions";

/**
 * The legacy routes, hidden from the contract. `dispatch` is the 1.7 API router; it is passed in so the legacy
 * routes sit beside it on the root app and never enter the route table the SDK contract is checked against.
 */
export function createLegacyApiRoutes(dispatch: Dispatch): Elysia<"/v1"> {
	const app = new Elysia({ name: "LegacyApi1_6", prefix: "/v1" });
	const hidden = { detail: { hide: true }, parse: "none" } as const;
	// The outer global derives already resolved this request's session and paid its global
	// rate-limit consume; each inner dispatch target reuses both instead of paying them again.
	// Authorization and per-route limits still run on the inner route.
	const innerDispatchFor =
		(source: Request): Dispatch =>
		(target) => {
			markCompatSessionReuse(source, target);
			markCompatRateLimitReuse(source, target);

			return dispatch(target);
		};
	app.get(
		"/bootstrap",
		async ({ request }) => {
			reportUse("GET /v1/bootstrap");

			return withDeprecation(await composeBootstrap(request, innerDispatchFor(request)));
		},
		hidden,
	);
	for (const rewrite of [
		...ACCOUNT_REWRITES,
		...CONTENT_REWRITES,
		...TITLE_REWRITES,
		...ADMIN_REWRITES,
		...ME_REWRITES,
		...SYSTEM_REWRITES,
		...EXT_REWRITES,
	]) {
		app.route(
			rewrite.method,
			rewrite.from,
			async ({ request, params }) => {
				reportUse(`${rewrite.method} /v1${rewrite.from}`);
				const bytes = await request.arrayBuffer();
				const source = lazyRequestParts(params, getSearchParams(request.url), request.headers.get("cookie") ?? "", bytes);
				if ("run" in rewrite) return withDeprecation(await rewrite.run(request, source.parts, innerDispatchFor(request)));
				const target = rewrite.to(source.parts);
				const answer = await innerDispatchFor(request)(
					targetRequest(request, target, bytes, { parseAnswer: rewrite.reply !== undefined, callerBody: source.parsedBody }),
				);
				if (!rewrite.reply) return withDeprecation(answer);

				return withDeprecation(await rewrite.reply(answer, source.parts));
			},
			hidden,
		);
	}

	return app;
}
