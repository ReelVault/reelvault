import {
	BulkDeleteBodySchema,
	BulkRefreshBodySchema,
	BulkResultSchema,
	CreateMediaFileSchema,
	MediaChapterSchema,
	MediaFileFiltersSchema,
	MediaFileScanResultSchema,
	MediaFileSortingSchema,
	MediaMarkerSchema,
	type MetadataState,
	OperationQueuedResponseSchema,
	PageResponseSchema,
	PlaybackArtifactSchema,
	ReassignMediaFileSchema,
	SetMediaMarkersSchema,
	TrickplayDeleteResultSchema,
	UpdateMediaFileSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import {
	BinaryResponseSchema,
	commonModel,
	FieldsSchema,
	includeFieldSchema,
	listQuerySchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common/common.schema";
import { MediaFileArtifactParams, MediaFileIdParams } from "@/api/schemas/common/route-params.schema";
import {
	MediaFileByIdWithTechnicalStreamsSchema,
	MediaFileListItemWithTechnicalStreamsSchema,
	MediaFileWithTechnicalStreamsSchema,
} from "@/api/schemas/media/media-file-technical.schema";
import { assertRouteMediaAccess } from "@/api/utils/access-context.utils";
import { actorContext } from "@/api/utils/audit-context.utils";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import {
	mediaFileActions,
	type ResourceActionContext,
	toResourceActionContext,
} from "@/services/auth/permissions/resource-actions.service";
import { parseMetadataIncludes, withMetadataState } from "@/services/catalog/metadata/records/metadata-state.reader";
import { mediaService } from "@/services/media/media-files/media-files.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { trickplayAdminService } from "@/services/trickplay/trickplay-admin.service";
import { assertMediaFileVisibleToProfile } from "@/services/users/ratings/content-rating.service";
import { createLogger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

const trickplayAuditLogger = createLogger("MediaFilesTrickplayRoutes");

const MEDIA_FILE_INCLUDES = ["state", "actions", "streams", "artifacts", "chapters"] as const;
const MEDIA_FILE_INCLUDE_NAMES: ReadonlySet<string> = new Set(MEDIA_FILE_INCLUDES);

/** The stream rows that ride only under `include=streams`; the stream counts are fields-driven, so a projection may add them without the rows. */
const STREAM_KEYS = ["videoStreams", "audioStreams", "subtitles"] as const;

/**
 * The shared `include` query: at most five names. The names themselves are
 * checked by the handler against `MEDIA_FILE_INCLUDES`, so an unknown one
 * answers `validation.invalid_include` instead of a schema error.
 */
const MediaFileIncludeQuerySchema = t.Object({
	include: includeFieldSchema(MEDIA_FILE_INCLUDES.length),
});

/** `GET /:mediaFileId` query: `fields` plus the shared `include`. */
const MediaFileByIdQuerySchema = t.Composite([FieldsSchema, MediaFileIncludeQuerySchema]);

/** `GET /` query: pagination, `fields`, filters and sorting, plus the shared `include`. */
const MediaFileListQuerySchema = t.Composite([
	listQuerySchema({ filters: MediaFileFiltersSchema, sorting: MediaFileSortingSchema }),
	MediaFileIncludeQuerySchema,
]);

function stringField(entity: unknown, key: string): string | undefined {
	if (!isRecord(entity)) return undefined;

	const value = entity[key];

	return typeof value === "string" ? value : undefined;
}

/**
 * The active profile's state of the file's title — the same `state` a title
 * carries — read from the file's `metadataId`. Without a profile (or a
 * projection that dropped `metadataId`) no state can be reported.
 */
async function mediaFileState(entity: unknown, profileId: string | undefined): Promise<MetadataState | undefined> {
	if (profileId === undefined) return undefined;

	const metadataId = stringField(entity, "metadataId");
	if (metadataId === undefined) return undefined;

	const page = await withMetadataState({ data: [{ id: metadataId }] }, profileId);

	return page.data[0]?.state;
}

type MediaFileByIdRow = (typeof MediaFileByIdWithTechnicalStreamsSchema)["static"];
type MediaFileListRow = (typeof MediaFileListItemWithTechnicalStreamsSchema)["static"];
type MediaFilePageRow = Awaited<ReturnType<typeof mediaService.getAll>>["data"][number];

/** The fragments the by-id read does not already carry: artifacts, chapters and state, each only when asked for. */
async function mediaFileFragments(
	mediaFileId: string,
	entity: unknown,
	included: ReadonlySet<string>,
	profileId: string | undefined,
): Promise<Pick<MediaFileByIdRow, "artifacts" | "chapters" | "state">> {
	const fragment: Pick<MediaFileByIdRow, "artifacts" | "chapters" | "state"> = {};

	if (included.has("artifacts")) fragment.artifacts = await mediaService.listArtifacts(mediaFileId);
	if (included.has("chapters")) fragment.chapters = await mediaService.listChapters(mediaFileId);
	if (included.has("state")) {
		const state = await mediaFileState(entity, profileId);

		if (state !== undefined) fragment.state = state;
	}

	return fragment;
}

/** One row's share of the page fragments, each only when asked for. */
function mediaFileListFragment(
	mediaFileId: string,
	entity: unknown,
	included: ReadonlySet<string>,
	fragments: MediaFileListFragments,
): Pick<MediaFileListRow, "artifacts" | "chapters" | "state"> {
	const fragment: Pick<MediaFileListRow, "artifacts" | "chapters" | "state"> = {};

	if (included.has("artifacts")) fragment.artifacts = fragments.artifactsByFileId.get(mediaFileId) ?? [];
	if (included.has("chapters")) fragment.chapters = fragments.chaptersByFileId.get(mediaFileId) ?? [];
	if (included.has("state")) {
		const metadataId = stringField(entity, "metadataId");
		const state = metadataId === undefined ? undefined : fragments.stateByMetadataId.get(metadataId);
		if (state !== undefined) fragment.state = state;
	}

	return fragment;
}

/** The fragments of one list page, loaded once for the page and keyed for row assembly. */
interface MediaFileListFragments {
	artifactsByFileId: Map<string, Awaited<ReturnType<typeof mediaService.listArtifacts>>>;
	chaptersByFileId: Map<string, Awaited<ReturnType<typeof mediaService.listChapters>>>;
	stateByMetadataId: Map<string, MetadataState>;
}

/** The active profile's title states for the page's deduplicated metadata ids — one batched read. */
async function loadStateByMetadataId(metadataIds: readonly string[], profileId: string | undefined): Promise<Map<string, MetadataState>> {
	const stateByMetadataId = new Map<string, MetadataState>();
	if (profileId === undefined || metadataIds.length === 0) return stateByMetadataId;

	const page = await withMetadataState({ data: metadataIds.map((id) => ({ id })) }, profileId);
	for (const row of page.data) {
		if (row.state !== undefined) stateByMetadataId.set(row.id, row.state);
	}

	return stateByMetadataId;
}

/**
 * Loads the requested fragments for the whole page in one read each: the rows
 * already prove their files exist, so no per-row existence read runs.
 */
async function mediaFileListFragments(
	entities: readonly unknown[],
	included: ReadonlySet<string>,
	profileId: string | undefined,
): Promise<MediaFileListFragments> {
	const fileIds: string[] = [];
	const metadataIds: string[] = [];
	const seenFileIds = new Set<string>();
	const seenMetadataIds = new Set<string>();
	for (const entity of entities) {
		const mediaFileId = stringField(entity, "id");
		if (mediaFileId !== undefined && !seenFileIds.has(mediaFileId)) {
			seenFileIds.add(mediaFileId);
			fileIds.push(mediaFileId);
		}
		const metadataId = stringField(entity, "metadataId");
		if (metadataId !== undefined && !seenMetadataIds.has(metadataId)) {
			seenMetadataIds.add(metadataId);
			metadataIds.push(metadataId);
		}
	}

	const [artifactsByFileId, chaptersByFileId, stateByMetadataId] = await Promise.all([
		included.has("artifacts")
			? mediaService.listArtifactsByMediaFileIds(fileIds)
			: new Map<string, Awaited<ReturnType<typeof mediaService.listArtifacts>>>(),
		included.has("chapters")
			? mediaService.listChaptersByMediaFileIds(fileIds)
			: new Map<string, Awaited<ReturnType<typeof mediaService.listChapters>>>(),
		included.has("state") ? loadStateByMetadataId(metadataIds, profileId) : new Map<string, MetadataState>(),
	]);

	return { artifactsByFileId, chaptersByFileId, stateByMetadataId };
}

/**
 * One list row answers the core file row, restoring each fragment only on
 * request — the shape the by-id route answers for one file. The projected
 * stream counts stay: `fields` asks for them by name.
 */
function mediaFileListRow(
	entity: MediaFilePageRow,
	included: ReadonlySet<string>,
	actionContext: ResourceActionContext | undefined,
	fragments: MediaFileListFragments,
): MediaFileListRow {
	const result = { ...entity };

	// Neither is a list fragment: the library row, and the storage-only height column outside the core.
	Reflect.deleteProperty(result, "library");
	Reflect.deleteProperty(result, "defaultVideoHeight");
	if (!included.has("streams")) {
		for (const key of ["videoStreams", "audioStreams", "subtitles"]) Reflect.deleteProperty(result, key);
	}
	if (!included.has("actions")) Reflect.deleteProperty(result, "actions");

	const mediaFileId = stringField(entity, "id");
	const fragment = mediaFileId === undefined ? {} : mediaFileListFragment(mediaFileId, entity, included, fragments);

	let actions: ReturnType<typeof mediaFileActions> | undefined;
	if (actionContext !== undefined) {
		// A fields projection may drop isEnabled at runtime although the row type carries it.
		const isEnabled: unknown = entity.isEnabled;
		actions = mediaFileActions({ ...actionContext, mediaFile: { isEnabled: isEnabled === false ? false : undefined } });
	}

	return { ...result, ...(actions === undefined ? {} : { actions }), ...fragment };
}

export const mediaFilesRoutes = new Elysia({
	prefix: "/media-files",
	tags: ["Media Files"],
})
	.use(commonModel)
	.use(authMiddleware)
	.model({
		// Keep requested relation fields (e.g. audioStreams, colorRange) in the serialized response.
		"media-file.schema": MediaFileWithTechnicalStreamsSchema,
		"media-file.by-id.schema": MediaFileByIdWithTechnicalStreamsSchema,
		"media-files.paginated.schema": PageResponseSchema(MediaFileWithTechnicalStreamsSchema),
		"media-files.list.schema": PageResponseSchema(MediaFileListItemWithTechnicalStreamsSchema),
		"media-files.create.body": CreateMediaFileSchema,
		"media-files.update.body": UpdateMediaFileSchema,
		"media-files.reassign.body": ReassignMediaFileSchema,
	})
	.guard({ auth: true, profileUnlessOpenAccount: true })
	.get(
		"/",
		async ({ query, profile, user }) => {
			const included = parseMetadataIncludes(query.include, MEDIA_FILE_INCLUDE_NAMES);
			const page = await mediaService.getAll(query, profile?.id, included);
			const actionContext = included.has("actions") ? toResourceActionContext(user, profile, serverCapabilitiesService.get()) : undefined;

			const fragments = await mediaFileListFragments(page.data, included, profile?.id);
			const data = page.data.map((entity) => mediaFileListRow(entity, included, actionContext, fragments));

			return { ...page, data };
		},
		{
			query: MediaFileListQuerySchema,
			response: { ...ROUTE_ERRORS.AUTH, 200: "media-files.list.schema" },
			// Bursty browse traffic repeats the same page seconds apart; the key already
			// carries the session and profile, and catalog/media writes flush it.
			...cached({ maxAge: 10, private: true }),
			detail: {
				description:
					"Retrieve a paginated list of media files with extensive filtering by library, metadata, and technical properties. Each row is the media file row by default; `fields` projects the row, and `include` adds its video, audio and subtitle tracks (`streams`), its generated artifacts (`artifacts`), its container chapters (`chapters`), the active profile's title state (`state`) or the actions the caller may run (`actions`). An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
	.post(
		"/bulk-delete",
		async ({ body, user, request }) => await mediaService.deleteMany(body.ids, { force: body.force }, actorContext({ user, request })),
		{
			adminOnly: true,
			rateLimit: routeLimit("media-files-bulk-delete", 10),
			body: BulkDeleteBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: BulkResultSchema },
			detail: {
				description:
					"Remove up to 50 media file records in turn. A delete is held back while a stream plays one of the files, unless force is set.",
			},
		},
	)
	.post(
		"/bulk-refresh",
		async ({ body, status, user, request }) => {
			if ("all" in body) return status(202, await mediaService.refreshAll(actorContext({ user, request })));

			return status(202, await mediaService.refreshMany(body.ids, actorContext({ user, request })));
		},
		{
			adminOnly: true,
			rateLimit: routeLimit("media-files-bulk-refresh", 30),
			body: BulkRefreshBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 202: t.Union([BulkResultSchema, OperationQueuedResponseSchema]) },
			detail: {
				description:
					"Queue a technical refresh for up to 50 media files in one request, each id reporting whether it was queued, or for all media files with `{ all: true }`, which answers the queued operation instead.",
			},
		},
	)
	.post(
		"/:mediaFileId/trickplay",
		async ({ params, status }) => {
			const { operationId } = await trickplayAdminService.enqueueGeneration(params.mediaFileId);

			return status(202, { success: true, operationId, status: "pending" as const });
		},
		{
			adminOnly: true,
			rateLimit: routeLimit("admin-trickplay-generate", 10),
			params: MediaFileIdParams,
			response: {
				...ROUTE_ERRORS.ADMIN,
				202: OperationQueuedResponseSchema,
			},
			detail: { description: "Enqueue trickplay generation for a single media file." },
		},
	)
	.delete(
		"/:mediaFileId/trickplay",
		async ({ params, user, request }) => {
			const result = { ...(await trickplayAdminService.deletePreviews([params.mediaFileId])), dryRun: false };
			recordAuditSafe(
				{
					action: "delete",
					resourceType: "trickplay",
					resourceId: params.mediaFileId,
					summary: `${result.artifacts} trickplay artifact(s) removed`,
					context: actorContext({ user, request }),
				},
				trickplayAuditLogger,
			);

			return result;
		},
		{
			adminOnly: true,
			rateLimit: routeLimit("admin-trickplay-media-delete", 10),
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN, 200: TrickplayDeleteResultSchema },
			detail: { description: "Remove the core trickplay previews of one media file. Files without previews are left alone." },
		},
	)
	.get(
		"/:mediaFileId/artifacts",
		async ({ params, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await mediaService.listArtifacts(params.mediaFileId);
		},
		{
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: t.Array(PlaybackArtifactSchema) },
			detail: {
				description: "List artifacts generated for a media file by core or plugins.",
			},
		},
	)
	.get(
		"/:mediaFileId/artifacts/:artifactId",
		async ({ params, set, user, profile }) => {
			// awaits: sequential — access is checked before the artifact is read
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);
			const { artifact, file } = await mediaService.getArtifact(params.mediaFileId, params.artifactId);

			set.headers["Content-Type"] = artifact.contentType;
			// Access-checked content: a shared cache must never replay it to another
			// viewer after a policy change, so keep it browser-private.
			set.headers["Cache-Control"] = "private, max-age=86400, immutable";

			return file;
		},
		{
			params: MediaFileArtifactParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, ...BinaryResponseSchema },
			detail: {
				description: "Read an artifact through the server without exposing its storage path.",
			},
		},
	)
	.get(
		"/:mediaFileId/chapters",
		async ({ params, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await mediaService.listChapters(params.mediaFileId);
		},
		{
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: t.Array(MediaChapterSchema, { maxItems: 500 }) },
			detail: {
				description: "List the container chapters of a media file in playback order, separate from intro/credits markers.",
			},
		},
	)
	.get(
		"/:mediaFileId/markers",
		async ({ params, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await mediaService.listMarkers(params.mediaFileId);
		},
		{
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: t.Array(MediaMarkerSchema) },
			detail: {
				description: "List timeline markers (intro, credits, chapters, recap) for a media file.",
			},
		},
	)
	.post(
		"/:mediaFileId/markers",
		async ({ params, body, user, request }) => {
			return await mediaService.setMarkers(params.mediaFileId, body.markers, actorContext({ user, request }));
		},
		{
			rateLimit: routeLimit("media-file-markers-set", 60),
			adminOnly: true,
			params: MediaFileIdParams,
			body: SetMediaMarkersSchema,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: t.Array(MediaMarkerSchema) },
			detail: {
				description: "Set or replace timeline markers for a media file.",
			},
		},
	)
	.delete(
		"/:mediaFileId/markers",
		async ({ params, user, request, set }) => {
			await mediaService.deleteMarkers(params.mediaFileId, actorContext({ user, request }));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("media-file-markers-clear", 30),
			adminOnly: true,
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				description: "Delete all timeline markers for a media file.",
			},
		},
	)
	.get(
		"/:mediaFileId",
		async ({ params, query, user, profile }) => {
			const included = parseMetadataIncludes(query.include, MEDIA_FILE_INCLUDE_NAMES);

			// awaits: sequential — visibility is checked before the file and its fragments are read
			await assertMediaFileVisibleToProfile(profile?.id, params.mediaFileId);
			const entity = await mediaService.getById(
				params.mediaFileId,
				query,
				toResourceActionContext(user, profile, serverCapabilitiesService.get()),
				included,
			);

			if (!isRecord(entity)) return entity;

			// The service read keeps its full relation shape for every other caller; this
			// route alone answers the core row, restoring each fragment only on request.
			const result = { ...entity };

			Reflect.deleteProperty(result, "library");
			if (!included.has("streams")) {
				for (const key of STREAM_KEYS) Reflect.deleteProperty(result, key);
			}
			if (!included.has("actions")) Reflect.deleteProperty(result, "actions");

			const fragments = await mediaFileFragments(params.mediaFileId, entity, included, profile?.id);

			return { ...result, ...fragments };
		},
		{
			params: MediaFileIdParams,
			query: MediaFileByIdQuerySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "media-file.by-id.schema" },
			detail: {
				description:
					"Retrieve technical details about a specific media file by its ID. The response is the media file row by default; `fields` projects the row, and `include` adds its video, audio and subtitle tracks (`streams`), its generated artifacts (`artifacts`), its container chapters (`chapters`), the active profile's title state (`state`) or the actions the caller may run (`actions`). An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
	.post(
		"/:mediaFileId/refresh",
		async ({ params, status, user, request }) =>
			status(202, await mediaService.refresh(params.mediaFileId, actorContext({ user, request }))),
		{
			rateLimit: routeLimit("media-file-refresh", 10),
			adminOnly: true,
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 202: OperationQueuedResponseSchema },
			detail: {
				description: "Refresh technical stream data with ffprobe and metadata from the linked provider.",
			},
		},
	)
	.post(
		"/:mediaFileId/verify",
		async ({ params, body, request }) => {
			return await mediaService.scan(params.mediaFileId, body, request.signal);
		},
		{
			adminOnly: true,
			rateLimit: routeLimit("media-file-scan", 10),
			params: MediaFileIdParams,
			body: t.Optional(
				t.Object({
					durationSeconds: t.Optional(t.Nullable(t.Integer({ minimum: 1, maximum: 3_600 }))),
				}),
			),
			response: {
				200: MediaFileScanResultSchema,
				...ROUTE_ERRORS.ADMIN_NOT_FOUND,
			},
			detail: {
				description: "Verify media file existence, readability, ffprobe compatibility, and run a quick decode integrity check.",
			},
		},
	)
	.delete(
		"/:mediaFileId",
		async ({ params, user, request, set }) => {
			await mediaService.delete(params.mediaFileId, actorContext({ user, request }));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("media-file-delete", 10),
			adminOnly: true,
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				description: "Remove a media file record from the database. This does not delete the physical file.",
			},
		},
	)
	.patch(
		"/:mediaFileId",
		async ({ params, body, query, user, request }) =>
			await mediaService.update(params.mediaFileId, body, query, actorContext({ user, request })),
		{
			rateLimit: routeLimit("media-file-update", 30),
			adminOnly: true,
			params: MediaFileIdParams,
			body: "media-files.update.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "media-file.schema" },
			detail: {
				description: "Modify an existing media file record's metadata or associations.",
			},
		},
	)
	.post(
		"/:mediaFileId/reassign",
		async ({ params, body, query, user, request }) =>
			await mediaService.reassign(params.mediaFileId, body, query, actorContext({ user, request })),
		{
			rateLimit: routeLimit("media-file-reassign", 10),
			adminOnly: true,
			params: MediaFileIdParams,
			body: "media-files.reassign.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "media-file.schema" },
			detail: {
				description: "Reassign a media file to different metadata (either existing in library or newly imported from a provider).",
			},
		},
	);
