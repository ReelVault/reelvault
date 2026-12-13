import type { MetadataDetailsViewQuery } from "@reelvault/sdk/common";
import Elysia, { t } from "elysia";
import { markCompatSessionReuse, peekResolvedSession } from "@/api/middleware/auth/auth.middleware";
import { markCompatRateLimitReuse } from "@/api/middleware/http/rate-limit.middleware";
import { FieldsSchema } from "@/api/schemas/common/common.schema";
import { withEtagResponse } from "@/api/utils/etag.utils";
import { type ResourceActionContext, toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import type { ResolvedSession } from "@/services/auth/sessions/session-resolver.service";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { assertViewerProfileKnown } from "@/services/users/ratings/content-rating.service";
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
const DETAILS_VIEW_SECTION_NAMES: ReadonlySet<string> = new Set(DETAILS_VIEW_SECTIONS);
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

interface DetailsViewCaller {
	profileId: string | undefined;
	userId: string | undefined;
	actionContext: ResourceActionContext;
}

/**
 * The caller's facts for the details view, read off the `/me` answer the same way the title route derived them from
 * the resolved session: the profile and user ids, and the action context (role, profile presence, live capabilities).
 */
function callerFromMe(meBody: Record<string, unknown>): DetailsViewCaller {
	const profile = isRecord(meBody.profile) ? meBody.profile : undefined;
	const profileId = profile !== undefined && typeof profile.id === "string" ? profile.id : undefined;
	const user = isRecord(meBody.user) ? meBody.user : undefined;
	const userId = user !== undefined && typeof user.id === "string" ? user.id : undefined;

	return detailsViewCaller(user, userId, profileId);
}

/**
 * The same caller facts read off the already-resolved verdict instead of a `/me` round trip:
 * `peekResolvedSession` returns the very user/profile objects the `/me` handler serializes
 * (the derive resolved them), so ids and role match `callerFromMe` exactly. What this skips
 * never fed the caller facts — `getMe`'s policy resolution, serialization and response
 * validation — so a `/me`-only failure no longer short-circuits the details view (the one
 * disclosed divergence of this fast path).
 */
function callerFromResolvedSession(resolved: ResolvedSession): DetailsViewCaller {
	return detailsViewCaller(resolved.user ?? undefined, resolved.user?.id, resolved.profile?.id);
}

function detailsViewCaller(
	user: { role?: unknown } | undefined,
	userId: string | undefined,
	profileId: string | undefined,
): DetailsViewCaller {
	const actionContext = toResourceActionContext(
		user === undefined ? undefined : { role: user.role === "admin" ? ("admin" as const) : ("user" as const) },
		profileId === undefined ? undefined : { id: profileId },
		serverCapabilitiesService.get(),
	);

	return { profileId, userId, actionContext };
}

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
			reportUse("GET /v1/metadata/:metadataId/details-view");
			const included = parseMetadataIncludes(query.include, DETAILS_VIEW_SECTION_NAMES);
			const detailsQuery: MetadataDetailsViewQuery = {
				fields: query.fields,
				include: query.include === undefined ? undefined : DETAILS_VIEW_SECTIONS.filter((section) => included.has(section)),
			};
			const dispatchInner = innerDispatchFor(request);
			// A signed-in verdict the outer derive already resolved answers the caller without a
			// `/me` round trip. Everything else (anonymous, public, or no verdict stored for this
			// request) falls through to that dispatch byte-for-byte, error envelope included.
			const peeked = peekResolvedSession(request);
			let caller: DetailsViewCaller;
			if (peeked?.user !== null && peeked?.user !== undefined) {
				caller = callerFromResolvedSession(peeked);
			} else {
				const me = await dispatchInner(targetRequest(request, { method: "GET", path: "/me" }, NO_BYTES, { parseAnswer: true }));
				if (!me.ok) return withDeprecation(me);
				caller = callerFromMe(await jsonOf(me));
			}
			// The caller's actions come from the details bundle itself: its media files are exactly the rows the dropped
			// title dispatch counted (`metadataId` filter, `isEnabled` revived boolean).
			const { profileId, userId, actionContext } = caller;
			try {
				if (userId !== undefined) await assertViewerProfileKnown(userId, profileId);
				const answer = await withEtagResponse(
					request,
					set,
					async () => await metadataService.getDetailsView(params.metadataId, profileId, actionContext, detailsQuery),
					{ profileId },
				);

				return withDeprecation(answer);
			} catch (error) {
				// Only a failure asks the title route again: its error envelope (which names the 1.7 title path) was this
				// legacy answer's error before. When it answers fine, the local failure surfaces exactly as it did then.
				const actionsAnswer = await dispatchInner(
					targetRequest(request, { method: "GET", path: `/metadata/${enc(params.metadataId)}`, query: { include: "actions" } }, NO_BYTES, {
						parseAnswer: true,
					}),
				);
				if (!actionsAnswer.ok) return withDeprecation(actionsAnswer);

				throw error;
			}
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
				const source = lazyRequestParts(params, request.url, () => request.headers.get("cookie") ?? "", bytes);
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
