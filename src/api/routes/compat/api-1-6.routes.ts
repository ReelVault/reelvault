import { IncludeQuerySchema } from "@reelvault/sdk/common";
import Elysia, { t } from "elysia";
import { markCompatSessionReuse, peekResolvedSession, requireUser } from "@/api/middleware/auth/auth.middleware";
import { markCompatRateLimitReuse } from "@/api/middleware/http/rate-limit.middleware";
import { FieldsSchema } from "@/api/schemas/common/common.schema";
import { MediaFileIdParams } from "@/api/schemas/common/route-params.schema";
import { withEtagResponse } from "@/api/utils/etag.utils";
import { toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import {
	type DetailsViewCaller,
	detailsViewCallerFromMe,
	detailsViewCallerFromResolvedSession,
	getApi16DetailsView,
} from "@/services/compat/api-1-6-details.reader";
import { API_1_6_DETAILS_VIEW_SECTIONS, type Api16DetailsViewQuery } from "@/services/compat/api-1-6-details.schema";
import { getApi16PlaybackView } from "@/services/compat/api-1-6-playback-view.reader";
import { API_1_6_PLAYBACK_VIEW_SECTIONS, type Api16PlaybackViewQuery } from "@/services/compat/api-1-6-playback-view.schema";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { assertMediaFileVisibleToProfile, assertViewerProfileKnown } from "@/services/users/ratings/content-rating.service";
import { isRecord } from "@/utils/types/type.utils";
import { OuterBodyRequiredError } from "./api-1-6.errors";
import {
	type Composed,
	type Dispatch,
	enc,
	jsonOf,
	type LazyRequestParts,
	lazyRequestParts,
	NO_BYTES,
	type Rewrite,
	reportUse,
	type Target,
	targetRequest,
	withDeprecation,
} from "./api-1-6.utils";
import { ACCOUNT_REWRITES } from "./api-1-6-account.definitions";
import { ADMIN_REWRITES } from "./api-1-6-admin.definitions";
import { composeBootstrap } from "./api-1-6-bootstrap.utils";
import { CONTENT_REWRITES } from "./api-1-6-content.definitions";
import { EXT_REWRITES } from "./api-1-6-ext.definitions";
import { ME_REWRITES } from "./api-1-6-me.definitions";
import { SYSTEM_REWRITES } from "./api-1-6-system.definitions";
import { TITLE_REWRITES } from "./api-1-6-title.definitions";

const DETAILS_VIEW_SECTION_NAMES: ReadonlySet<string> = new Set(API_1_6_DETAILS_VIEW_SECTIONS);
const PLAYBACK_VIEW_SECTION_NAMES: ReadonlySet<string> = new Set(API_1_6_PLAYBACK_VIEW_SECTIONS);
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

interface OuterParts {
	source: LazyRequestParts;
	bytes: ArrayBuffer;
}

/**
 * The caller's parts and bytes for a composed run (a simple rewrite builds its target byte-less first,
 * in `rewriteTarget`). A GET run never reads the caller's body, and a run that reads the body from the
 * request itself (the artwork upload's formData) must not have it read first — Bun throws on a second
 * body read — so those skip the outer read and build parts without bytes. Every other run keeps the
 * eager read its body access needs, since a run cannot be built twice.
 */
async function outerParts(rewrite: Rewrite | Composed, request: Request, params: Record<string, string>): Promise<OuterParts> {
	const cookie = () => request.headers.get("cookie") ?? "";
	const skipOuterBody = rewrite.method === "GET" || ("run" in rewrite && rewrite.readsBodyFromRequest === true);
	let bytes = NO_BYTES;
	if (!skipOuterBody) bytes = await request.arrayBuffer();

	return { source: lazyRequestParts(params, request.url, cookie, skipOuterBody ? undefined : bytes), bytes };
}

interface RewriteTarget {
	target: Target;
	outer: OuterParts;
	/**
	 * What the inner request forwards: the caller's body stream for a raw upload whose body was never
	 * read (the inner parser pulls the same bytes, so the body is never held in memory twice), and the
	 * buffered bytes in every other case.
	 */
	upload: ArrayBuffer | ReadableStream<Uint8Array>;
}

/**
 * The target of one rewrite, built from byte-less parts first so a target that never reads the caller's
 * body — a raw upload above all — never pays to buffer it; a target that does read it rebuilds once with
 * the bytes loaded (a `to` is pure target construction, so building it twice changes nothing). A raw
 * target then forwards the caller's body stream itself, unless the bytes were already loaded to build
 * it or a reply mapper could still read them after the inner dispatch consumed the stream.
 */
async function rewriteTarget(rewrite: Rewrite, request: Request, params: Record<string, string>): Promise<RewriteTarget> {
	const cookie = () => request.headers.get("cookie") ?? "";
	let outer: OuterParts = { source: lazyRequestParts(params, request.url, cookie), bytes: NO_BYTES };
	let target: Target;
	try {
		target = rewrite.to(outer.source.parts);
	} catch (error) {
		if (!(error instanceof OuterBodyRequiredError)) throw error;
		const bytes = await request.arrayBuffer();
		outer = { source: lazyRequestParts(params, request.url, cookie, bytes), bytes };
		target = rewrite.to(outer.source.parts);
	}
	let upload: ArrayBuffer | ReadableStream<Uint8Array> = outer.bytes;
	if (target.raw === true && outer.bytes === NO_BYTES && rewrite.reply === undefined) {
		upload = request.body ?? NO_BYTES;
	}

	return { target, outer, upload };
}

/** `GET /playback-sessions/view/:mediaFileId`, kept reachable for 1.6 clients only. */
function registerPlaybackViewRoute(app: Elysia<"/v1">): void {
	app.get(
		"/playback-sessions/view/:mediaFileId",
		async ({ params, query, request, set }) => {
			reportUse("GET /v1/playback-sessions/view/:mediaFileId");
			const resolved = peekResolvedSession(request);
			const user = resolved?.user ?? null;
			requireUser(user);
			const profile = resolved?.profile ?? undefined;

			// An unknown section name is refused here, before any read runs.
			const included = parseMetadataIncludes(query.include, PLAYBACK_VIEW_SECTION_NAMES);
			const legacyQuery: Api16PlaybackViewQuery = {
				include: API_1_6_PLAYBACK_VIEW_SECTIONS.filter((section) => included.has(section)),
			};
			const include = new Set(legacyQuery.include);

			const answer = await withEtagResponse(
				request,
				set,
				async () => {
					await assertMediaFileVisibleToProfile(profile?.id, params.mediaFileId);

					return await getApi16PlaybackView(
						params.mediaFileId,
						profile?.id,
						toResourceActionContext(user, profile, serverCapabilitiesService.get(), await resolveProfilePolicy(profile?.id)),
						include,
					);
				},
				{
					// Progress/user-state changes are invalidated per profile by
					// invalidateProfileResponseBodies() on progress writes.
					profileId: profile?.id,
				},
			);

			return withDeprecation(answer);
		},
		{
			params: MediaFileIdParams,
			query: IncludeQuerySchema,
			deduplicate: {},
			parse: "none",
			detail: { hide: true },
		},
	);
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
			const detailsQuery: Api16DetailsViewQuery = {
				fields: query.fields,
				include: query.include === undefined ? undefined : API_1_6_DETAILS_VIEW_SECTIONS.filter((section) => included.has(section)),
			};
			const dispatchInner = innerDispatchFor(request);
			// A signed-in verdict the outer derive already resolved answers the caller without a
			// `/me` round trip. Everything else (anonymous, public, or no verdict stored for this
			// request) falls through to that dispatch byte-for-byte, error envelope included.
			const peeked = peekResolvedSession(request);
			let caller: DetailsViewCaller;
			if (peeked?.user !== null && peeked?.user !== undefined) {
				caller = detailsViewCallerFromResolvedSession(peeked, await resolveProfilePolicy(peeked.profile?.id));
			} else {
				const me = await dispatchInner(targetRequest(request, { method: "GET", path: "/me" }, NO_BYTES, { parseAnswer: true }));
				if (!me.ok) return withDeprecation(me);
				const meBody = await jsonOf(me);
				const meProfile = isRecord(meBody.profile) ? meBody.profile : undefined;
				const meProfileId = meProfile !== undefined && typeof meProfile.id === "string" ? meProfile.id : undefined;
				caller = detailsViewCallerFromMe(meBody, await resolveProfilePolicy(meProfileId));
			}
			// The caller's actions come from the details bundle itself: its media files are exactly the rows the dropped
			// title dispatch counted (`metadataId` filter, `isEnabled` revived boolean).
			const { profileId, userId, actionContext } = caller;
			try {
				if (userId !== undefined) await assertViewerProfileKnown(userId, profileId);
				const answer = await withEtagResponse(
					request,
					set,
					async () => await getApi16DetailsView(params.metadataId, profileId, actionContext, detailsQuery),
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
	registerPlaybackViewRoute(app);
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
				const dispatchInner = innerDispatchFor(request);
				if ("run" in rewrite) {
					const outer = await outerParts(rewrite, request, params);

					return withDeprecation(await rewrite.run(request, outer.source.parts, dispatchInner));
				}
				const { target, outer, upload } = await rewriteTarget(rewrite, request, params);
				const answer = await dispatchInner(
					targetRequest(request, target, upload, { parseAnswer: rewrite.reply !== undefined, callerBody: outer.source.parsedBody }),
				);
				if (!rewrite.reply) return withDeprecation(answer);

				return withDeprecation(await rewrite.reply(answer, outer.source.parts));
			},
			hidden,
		);
	}

	return app;
}
