import { IncludeQuerySchema } from "@reelvault/sdk/common";
import { t } from "elysia";

import { peekResolvedSession, requireUser } from "@/api/middleware/auth/auth.middleware";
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
import { type Api16DetailsViewQuery, API_1_6_DETAILS_VIEW_SECTIONS } from "@/services/compat/api-1-6-details.schema";
import { getApi16PlaybackView } from "@/services/compat/api-1-6-playback-view.reader";
import { type Api16PlaybackViewQuery, API_1_6_PLAYBACK_VIEW_SECTIONS } from "@/services/compat/api-1-6-playback-view.schema";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { assertMediaFileAllowedForProfile, assertViewerProfileKnown } from "@/services/users/ratings/content-rating.service";
import { isRecord } from "@/utils/types/type.utils";

import { composeBootstrap } from "./api-1-6-bootstrap.utils";
import type { LegacyResponseSet } from "./api-1-6-route.types";
import { type Composed, type Dispatch, enc, jsonOf, NO_BYTES, param, type RequestParts, targetRequest } from "./api-1-6.utils";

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

/** The legacy `include` query in the shape Elysia's query parser handed the handler: absent, one string or a list. */
function includeValues(parts: RequestParts): string | string[] | undefined {
	const values = parts.query.getAll("include");
	if (values.length === 0) return undefined;
	if (values.length === 1) return values[0];

	return values;
}

/** 1.6 answered the whole viewer in one read; 1.7 splits it into the resources the website composes. */
const bootstrap: Composed = {
	method: "GET",
	from: "/bootstrap",
	run: (request, _parts, dispatch) => composeBootstrap(request, dispatch),
};

/** 1.6 read a title's hero, sections and actions in one payload; 1.7 serves each section through `include`. */
async function composeDetailsView(request: Request, parts: RequestParts, dispatch: Dispatch, set: LegacyResponseSet): Promise<Response> {
	const metadataId = param(parts, "metadataId");
	const include = includeValues(parts);
	const included = parseMetadataIncludes(include, DETAILS_VIEW_SECTION_NAMES);
	const detailsQuery: Api16DetailsViewQuery = {
		fields: parts.query.get("fields") ?? undefined,
		include: include === undefined ? undefined : API_1_6_DETAILS_VIEW_SECTIONS.filter((section) => included.has(section)),
	};
	// A signed-in verdict the outer derive already resolved answers the caller without a
	// `/me` round trip. Everything else (anonymous, public, or no verdict stored for this
	// request) falls through to that dispatch byte-for-byte, error envelope included.
	const peeked = peekResolvedSession(request);
	let caller: DetailsViewCaller;
	if (peeked?.user !== null && peeked?.user !== undefined) {
		caller = detailsViewCallerFromResolvedSession(peeked, await resolveProfilePolicy(peeked.profile?.id));
	} else {
		const me = await dispatch(targetRequest(request, { method: "GET", path: "/me" }, NO_BYTES, { parseAnswer: true }));
		if (!me.ok) return me;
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

		return await withEtagResponse(request, set, async () => await getApi16DetailsView(metadataId, profileId, actionContext, detailsQuery), {
			profileId,
		});
	} catch (error) {
		// Only a failure asks the title route again: its error envelope (which names the 1.7 title path) was this
		// legacy answer's error before. When it answers fine, the local failure surfaces exactly as it did then.
		const actionsAnswer = await dispatch(
			targetRequest(request, { method: "GET", path: `/metadata/${enc(metadataId)}`, query: { include: "actions" } }, NO_BYTES, {
				parseAnswer: true,
			}),
		);
		if (!actionsAnswer.ok) return actionsAnswer;

		throw error;
	}
}

const detailsView: Composed = {
	method: "GET",
	from: "/metadata/:metadataId/details-view",
	route: { query: LegacyDetailsViewQuerySchema },
	run: composeDetailsView,
};

/** 1.6 read one media file's playback screen in one payload; 1.7 serves the resources it joined. */
async function composePlaybackView(request: Request, parts: RequestParts, _dispatch: Dispatch, set: LegacyResponseSet): Promise<Response> {
	const resolved = peekResolvedSession(request);
	const user = resolved?.user ?? null;
	requireUser(user);
	const profile = resolved?.profile ?? undefined;

	// An unknown section name is refused here, before any read runs.
	const included = parseMetadataIncludes(includeValues(parts), PLAYBACK_VIEW_SECTION_NAMES);
	const legacyQuery: Api16PlaybackViewQuery = {
		include: API_1_6_PLAYBACK_VIEW_SECTIONS.filter((section) => included.has(section)),
	};
	const include = new Set(legacyQuery.include);
	const mediaFileId = param(parts, "mediaFileId");

	return await withEtagResponse(
		request,
		set,
		async () => {
			const policy = await resolveProfilePolicy(profile?.id);
			if (profile) await assertMediaFileAllowedForProfile(profile.id, mediaFileId, policy);

			return await getApi16PlaybackView(
				mediaFileId,
				profile?.id,
				toResourceActionContext(user, profile, serverCapabilitiesService.get(), policy, resolved?.apiKey?.scope),
				include,
			);
		},
		{
			// Progress/user-state changes are invalidated per profile by
			// invalidateProfileResponseBodies() on progress writes.
			profileId: profile?.id,
		},
	);
}

const playbackView: Composed = {
	method: "GET",
	from: "/playback-sessions/view/:mediaFileId",
	route: { params: MediaFileIdParams, query: IncludeQuerySchema, deduplicate: true },
	run: composePlaybackView,
};

/** The 1.6 decision composites 1.7 replaced with resource reads: bootstrap, the title details view and the playback view. */
export const VIEW_REWRITES: readonly Composed[] = [bootstrap, detailsView, playbackView];
