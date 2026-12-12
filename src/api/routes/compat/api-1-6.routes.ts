import type { MetadataDetailsViewQuery } from "@reelvault/sdk/common";
import Elysia, { t } from "elysia";
import { markCompatSessionReuse } from "@/api/middleware/auth/auth.middleware";
import { markCompatRateLimitReuse } from "@/api/middleware/http/rate-limit.middleware";
import { FieldsSchema } from "@/api/schemas/common/common.schema";
import { withEtagResponse } from "@/api/utils/etag.utils";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import { getSearchParams } from "@/utils/http/http.utils";
import { isRecord } from "@/utils/types/type.utils";
import { type Dispatch, enc, jsonOf, lazyRequestParts, NO_BYTES, reportUse, targetRequest, withDeprecation } from "./api-1-6.utils";
import { ACCOUNT_REWRITES } from "./api-1-6-account.definitions";
import { ADMIN_REWRITES } from "./api-1-6-admin.definitions";
import { composeBootstrap } from "./api-1-6-bootstrap.utils";
import { CONTENT_REWRITES } from "./api-1-6-content.definitions";
import { EXT_REWRITES } from "./api-1-6-ext.definitions";
import { ME_REWRITES } from "./api-1-6-me.definitions";
import { SYSTEM_REWRITES } from "./api-1-6-system.definitions";
import { TITLE_REWRITES } from "./api-1-6-title.definitions";

const DETAILS_VIEW_SECTIONS = ["similar", "collection", "mediaFiles", "seasons", "smartPlay", "userState"] as const;
// `include` stays a plain string (or strings) here: the section names are checked in the handler
// with `parseMetadataIncludes`, so an unknown name answers `validation.invalid_include` like the
// title routes, not a schema `validation.invalid_request`.
const LegacyDetailsViewQuerySchema = t.Composite([
	FieldsSchema,
	t.Object({
		include: t.Optional(
			t.Union([
				t.String({ minLength: 1, maxLength: 64 }),
				t.Array(t.String({ minLength: 1, maxLength: 64 }), { minItems: 1, maxItems: 6 }),
			]),
		),
	}),
]);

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
	app.get(
		"/metadata/:metadataId/details-view",
		async ({ params, query, request, set }) => {
			reportUse(`GET /v1/metadata/${params.metadataId}/details-view`);
			const included = parseMetadataIncludes(query.include, new Set(DETAILS_VIEW_SECTIONS));
			const detailsQuery: MetadataDetailsViewQuery = {
				fields: query.fields,
				include: query.include === undefined ? undefined : DETAILS_VIEW_SECTIONS.filter((section) => included.has(section)),
			};
			const dispatchInner = innerDispatchFor(request);
			const [me, actionsAnswer] = await Promise.all([
				dispatchInner(targetRequest(request, { method: "GET", path: "/me" }, NO_BYTES, { parseAnswer: true })),
				dispatchInner(
					targetRequest(request, { method: "GET", path: `/metadata/${enc(params.metadataId)}`, query: { include: "actions" } }, NO_BYTES, {
						parseAnswer: true,
					}),
				),
			]);
			if (!me.ok) return withDeprecation(me);
			if (!actionsAnswer.ok) return withDeprecation(actionsAnswer);
			const [meBody, actionsBody] = await Promise.all([jsonOf(me), jsonOf(actionsAnswer)]);
			const profile = isRecord(meBody.profile) ? meBody.profile : undefined;
			const profileId = profile !== undefined && typeof profile.id === "string" ? profile.id : undefined;
			const actions = actionsBody.actions;
			const answer = await withEtagResponse(
				request,
				set,
				async () => {
					const view = await metadataService.getDetailsView(params.metadataId, profileId, undefined, detailsQuery);
					return isRecord(actions) ? { ...view, actions } : view;
				},
				{ profileId },
			);
			return withDeprecation(answer);
		},
		{ query: LegacyDetailsViewQuerySchema, parse: "none", detail: { hide: true } },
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
