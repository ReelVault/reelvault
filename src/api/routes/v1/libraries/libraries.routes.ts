import {
	CreateLibrarySchema,
	LIBRARY_INCLUDES,
	LibraryDetailSchema,
	LibraryFiltersSchema,
	LibraryIconResponseSchema,
	LibraryImageResponseSchema,
	LibraryScanAllResponseSchema,
	LibraryScanCancelResponseSchema,
	LibrarySortingSchema,
	OperationQueuedResponseSchema,
	PageResponseSchema,
	UpdateLibrarySchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware, isAdminFragmentCaller } from "@/api/middleware/auth/auth.middleware";
import { cacheControlFor, cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import {
	BinaryNotModifiedSchema,
	commonModel,
	FieldsSchema,
	includeFieldSchema,
	listQuerySchema,
	projectedResponseSchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common/common.schema";
import { LibraryIdParams, LibraryPathParams } from "@/api/schemas/common/route-params.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { binaryFileResponse } from "@/api/utils/binary-response.utils";
import { headersFromRecord } from "@/api/utils/http-response.utils";
import { MAX_REQUEST_BODY_BYTES } from "@/config/server/server.constants";
import { sidecarAssetsService } from "@/modules/metadata-sidecars/sidecar-assets.service";
import { libraryActions, toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import { librariesService } from "@/services/libraries/libraries.service";
import { LIBRARY_ICON_MAX_BYTES } from "@/services/libraries/library-icon.utils";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { isRecord } from "@/utils/types/type.utils";

import {
	type FragmentOutcome,
	LIBRARY_STAT_KEYS,
	LibraryByIdResponseWithCountersSchema,
	libraryFragmentMaps,
	type LibraryHealthEntry,
	LibraryListItemWithCountersSchema,
	libraryListRow,
	pruneLibraryDetailConfiguration,
	pruneLibraryDetailPaths,
	pruneLibraryRow,
	requestedFields,
	resolveLibraryFragments,
	settled,
} from "./libraries-list.utils";

// The icon is a user-supplied file: no script, and no content from outside the response.
const LIBRARY_ICON_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
// The icon has no version of its own in the URL, so a client reloads it on every view and a 304 answers when the ETag still matches.
const LIBRARY_ICON_CACHE_CONTROL = cacheControlFor({ maxAge: 0, private: true });

const LIBRARY_INCLUDE_NAMES: ReadonlySet<string> = new Set(LIBRARY_INCLUDES);

/**
 * The shared `include` query: at most five names. The names themselves are
 * checked by the handler against `LIBRARY_INCLUDES`, so an unknown one answers
 * `validation.invalid_include` instead of a schema error.
 */
const LibraryIncludeQuerySchema = t.Object({
	include: includeFieldSchema(LIBRARY_INCLUDES.length),
});

/** `GET /:libraryId` query: `fields` plus the shared `include`. */
const LibraryByIdQuerySchema = t.Composite([
	FieldsSchema,
	t.Object({ siblings: t.Optional(t.BooleanString()) }),
	LibraryIncludeQuerySchema,
]);

/** `GET /` query: pagination, `fields`, filters and sorting, plus the shared `include`. */
const LibraryListQuerySchema = t.Composite([
	listQuerySchema({ filters: LibraryFiltersSchema, sorting: LibrarySortingSchema }),
	LibraryIncludeQuerySchema,
]);

export const librariesRoutes = new Elysia({
	prefix: "/libraries",
	tags: ["Libraries"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"library.schema": projectedResponseSchema(LibraryDetailSchema),
		"library.by-id.schema": projectedResponseSchema(LibraryByIdResponseWithCountersSchema),
		"libraries.paginated.schema": PageResponseSchema(projectedResponseSchema(LibraryListItemWithCountersSchema)),
		"libraries.create.body": CreateLibrarySchema,
		"libraries.update.body": UpdateLibrarySchema,
		"libraries.order.body": t.Object({ libraryIds: t.Array(t.String({ minLength: 1 })) }),
	})
	.guard({ auth: true })
	.get(
		"/",
		async ({ query, user, profile, profileLocked, apiKey }) => {
			const included = parseMetadataIncludes(query.include, LIBRARY_INCLUDE_NAMES);
			const requested = requestedFields(query.fields);
			const isAdmin = await isAdminFragmentCaller(user, profile, profileLocked, apiKey);
			const keepPaths = included.has("paths") && isAdmin;
			const keepStats = LIBRARY_STAT_KEYS.some((key) => requested.has(key));
			const [page, { scanByLibraryId, healthByLibraryId }] = await Promise.all([
				librariesService.getAll(query, {
					skipPaths: !keepPaths,
					skipStats: !(keepPaths || keepStats),
					configuration: included.has("configuration") && isAdmin,
				}),
				libraryFragmentMaps(included, isAdmin),
			]);
			let actions: ReturnType<typeof libraryActions> | undefined;

			if (included.has("actions"))
				actions = libraryActions(
					toResourceActionContext(user, profile, serverCapabilitiesService.get(), await resolveProfilePolicy(profile?.id), apiKey?.scope),
				);
			const data = page.data.map((entity) =>
				libraryListRow(entity, { included, requested, scanByLibraryId, healthByLibraryId, actions, isAdmin }),
			);

			return { ...page, data };
		},
		{
			query: LibraryListQuerySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: "libraries.paginated.schema" },
			// Home-screen staple; stats/paths already have 60 s server caches, this
			// trims repeat HTTP work. Library mutations bust it via the short TTL.
			...cached({ maxAge: 15, private: true }),
			detail: {
				operationId: "listLibraries",
				summary: "Retrieve a paginated list of all media libraries defined in the system",
				description:
					"Retrieve a paginated list of all media libraries defined in the system. Each row is the library row by default; `fields` projects the row, and `include` adds the actions the caller may run (`actions`), its current scan progress (`scan`, null when no scan is queued or running) or, for administrators, its path health (`health`), its paths (`paths`) and its scan/storage/provider policy (`configuration`). An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
	.post(
		"/",
		async ({ body, query, user, request, set }) => {
			set.status = 201;

			return await librariesService.create(body, query, actorContext({ user, request }));
		},
		{
			rateLimit: routeLimit("library-create", 10),
			adminOnly: true,
			body: "libraries.create.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 201: "library.schema" },
			detail: {
				operationId: "createLibrary",
				summary: "Add a new media library with specified paths and content type",
				description: "Add a new media library with specified paths and content type.",
			},
		},
	)
	.put(
		"/order",
		async ({ body, set }) => {
			await librariesService.reorder(body.libraryIds);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("library-order-update", 30),
			adminOnly: true,
			body: "libraries.order.body",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 204: t.Null() },
			detail: {
				operationId: "putLibrariesOrder",
				summary: "Set the order every client lists the libraries in",
				description:
					"Set the order every client lists the libraries in. Name each library exactly once, in the new order: each library's position becomes its sort order. A list that repeats, omits or invents a library is refused.",
			},
		},
	)
	.get(
		"/:libraryId",
		async ({ params, query, user, profile, profileLocked, apiKey }) => {
			const included = parseMetadataIncludes(query.include, LIBRARY_INCLUDE_NAMES);
			const requested = requestedFields(query.fields);
			const isAdmin = await isAdminFragmentCaller(user, profile, profileLocked, apiKey);
			const withSiblings = query.siblings === true;
			const keepPaths = included.has("paths") && isAdmin;
			const keepStats = LIBRARY_STAT_KEYS.some((key) => requested.has(key));
			// The scan fragment needs only the library id, so it starts beside the core read.
			const scanOutcomePromise = included.has("scan") ? settled(librariesService.getScanProgress()) : undefined;
			// When the answer keeps the paths too, the health fragment and the detail read share one
			// path read instead of selecting the same rows twice; health still stats every path itself.
			// A siblings answer loads the paths of a whole page, so there is nothing to replace there.
			let healthPathsPromise: ReturnType<typeof librariesService.getHealthPaths> | undefined;
			if (included.has("health") && isAdmin && keepPaths && !withSiblings) {
				healthPathsPromise = librariesService.getHealthPaths(params.libraryId);
			}
			// The health fragment starts beside the core read; its outcome is inspected only once the
			// core read has answered, which keeps a missing library's 404 ahead of any fragment failure.
			let healthOutcomePromise: Promise<FragmentOutcome<LibraryHealthEntry | undefined>> | undefined;
			if (included.has("health") && isAdmin) {
				healthOutcomePromise = settled(librariesService.getHealthForLibrary(params.libraryId, healthPathsPromise));
			}
			let loadOptions: Parameters<typeof librariesService.getById>[2];
			if (withSiblings) {
				loadOptions = { siblings: true, skipPaths: !isAdmin };
			} else {
				// A failed shared read stays a fragment failure (settled above): the core read falls
				// back to its own path select and still answers its 404 first.
				let sharedPaths: Awaited<ReturnType<typeof librariesService.getHealthPaths>> | undefined;
				if (healthPathsPromise !== undefined) {
					try {
						sharedPaths = await healthPathsPromise;
					} catch {
						// The health fragment outcome owns the error; the core read keeps its own path read.
					}
				}
				loadOptions = {
					skipPaths: !keepPaths,
					skipStats: !(keepPaths || keepStats),
					skipProviderPriorities: !requested.has("providerPriorities"),
					paths: sharedPaths,
				};
			}
			const entity = await librariesService.getById(
				params.libraryId,
				query,
				loadOptions,
				toResourceActionContext(user, profile, serverCapabilitiesService.get(), await resolveProfilePolicy(profile?.id), apiKey?.scope),
			);

			if (!isRecord(entity)) return entity;

			const fragments = await resolveLibraryFragments({
				entity,
				libraryId: params.libraryId,
				included,
				isAdmin,
				scanOutcomePromise,
				healthOutcomePromise,
			});

			// An explicit `siblings=true` keeps the full detail answer it always had;
			// otherwise this route alone answers the core row, restoring each fragment
			// only on request (the service keeps its full shape for other callers).
			if (withSiblings) {
				const detail = { ...entity, ...fragments };

				pruneLibraryDetailConfiguration(detail);
				if (!isAdmin) pruneLibraryDetailPaths(detail);

				return detail;
			}

			const result = { ...entity };

			pruneLibraryRow(result, requested);
			if (!included.has("actions")) Reflect.deleteProperty(result, "actions");
			if (!keepPaths) Reflect.deleteProperty(result, "paths");

			return { ...result, ...fragments };
		},
		{
			params: LibraryIdParams,
			query: LibraryByIdQuerySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "library.by-id.schema" },
			...cached({ maxAge: 15, private: true }),
			detail: {
				operationId: "getLibrary",
				summary: "Retrieve information about a specific library by its ID",
				description:
					"Retrieve information about a specific library by its ID. The response is the library row by default; `fields` projects the row, and `include` adds the actions the caller may run (`actions`), its current scan progress (`scan`, null when no scan is queued or running) or, for administrators, its path health (`health`), its paths (`paths`) and its scan/storage/provider policy (`configuration`). An unknown include value answers 400 `validation.invalid_include`. An explicit `siblings=true` answers the full detail including every other library, with path lists only for administrators.",
			},
		},
	)
	.post("/bulk-scan", async ({ status, user, request }) => status(202, await librariesService.scanAll(actorContext({ user, request }))), {
		adminOnly: true,
		rateLimit: routeLimit("library-scan-all", 10),
		response: { ...ROUTE_ERRORS.ADMIN, 202: LibraryScanAllResponseSchema },
		detail: {
			operationId: "bulkScanLibraries",
			summary: "Scan every library",
			description: "Queue a scan of every library. The scans run one after another, in library order.",
		},
	})
	.delete(
		"/:libraryId/scan",
		async ({ params, user, request }) => await librariesService.cancelScans(params.libraryId, actorContext({ user, request })),
		{
			adminOnly: true,
			rateLimit: routeLimit("library-scan-cancel", 30),
			params: LibraryIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: LibraryScanCancelResponseSchema },
			detail: {
				operationId: "deleteLibraryScan",
				summary: "Cancel the queued and running scans of a library, including its path scans and catch-up passes",
				description:
					"Cancel the queued and running scans of a library, including its path scans and catch-up passes. A later scan of the library picks up from the checkpoint this one left behind.",
			},
		},
	)
	.get("/:libraryId/sidecar-assets", async ({ params }) => await sidecarAssetsService.getIgnoredAssets(params.libraryId), {
		// Full recursive directory walk over every library root — admin tooling.
		adminOnly: true,
		rateLimit: routeLimit("library-sidecar-assets", 10),
		params: LibraryIdParams,
		response: {
			400: "error.response",
			...ROUTE_ERRORS.ADMIN_NOT_FOUND,
			200: t.Array(t.Object({ path: t.String(), fileName: t.String(), reason: t.String() })),
		},
		detail: {
			operationId: "getLibrarySidecarAssets",
			summary: "List ignored local sidecar assets inside configured library roots",
			description: "List ignored local sidecar assets inside configured library roots.",
		},
	})
	.patch(
		"/:libraryId",
		async ({ params, body, query, user, request }) =>
			await librariesService.update(params.libraryId, body, query, actorContext({ user, request })),
		{
			rateLimit: routeLimit("library-update", 30),
			adminOnly: true,
			params: LibraryIdParams,
			body: "libraries.update.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "library.schema" },
			detail: {
				operationId: "updateLibrary",
				summary: "Modify an existing library's name or paths",
				description: "Modify an existing library's name or paths.",
			},
		},
	)
	.delete(
		"/:libraryId",
		async ({ params, user, request, set }) => {
			await librariesService.delete(params.libraryId, actorContext({ user, request }));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("library-delete", 10),
			adminOnly: true,
			params: LibraryIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteLibrary",
				summary: "Permanently remove a library and its configuration from the system",
				description: "Permanently remove a library and its configuration from the system.",
			},
		},
	)
	.put(
		"/:libraryId/image",
		async ({ params, body, user, request }) =>
			await librariesService.uploadImage(params.libraryId, body.file, actorContext({ user, request })),
		{
			rateLimit: routeLimit("library-image-upload", 10),
			adminOnly: true,
			params: LibraryIdParams,
			body: t.Object({
				// The live `images.maxUploadBytes` setting is enforced in the service;
				// this only caps the HTTP body.
				file: t.File({ type: "image/*", maxSize: MAX_REQUEST_BODY_BYTES }),
			}),
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: LibraryImageResponseSchema },
			detail: {
				operationId: "putLibraryImage",
				summary: "Upload and optimize an image for the library, replacing its previous image",
				description: "Upload and optimize an image for the library, replacing its previous image. The source aspect ratio is preserved.",
			},
		},
	)
	.delete(
		"/:libraryId/image",
		async ({ params, user, request, set }) => {
			await librariesService.removeImage(params.libraryId, actorContext({ user, request }));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("library-image-remove", 10),
			adminOnly: true,
			params: LibraryIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteLibraryImage",
				summary: "Remove the library image; clients fall back to the library name's initials",
				description: "Remove the library image; clients fall back to the library name's initials.",
			},
		},
	)
	.put(
		"/:libraryId/icon",
		async ({ params, body, user, request }) =>
			await librariesService.uploadIcon(params.libraryId, body.file, actorContext({ user, request })),
		{
			adminOnly: true,
			rateLimit: routeLimit("library-icon-upload", 30),
			params: LibraryIdParams,
			body: t.Object({
				// The byte cap is also enforced in the service, which checks the real type of the bytes.
				file: t.File({ maxSize: LIBRARY_ICON_MAX_BYTES }),
			}),
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: LibraryIconResponseSchema },
			detail: {
				operationId: "putLibraryIcon",
				summary: "Upload a PNG, WebP, JPEG or SVG icon for the library, up to 256 KB, replacing its previous uploaded icon",
				description:
					"Upload a PNG, WebP, JPEG or SVG icon for the library, up to 256 KB, replacing its previous uploaded icon. The reply carries the stored `icon` value.",
			},
		},
	)
	.get(
		"/:libraryId/icon",
		async ({ params, request, set }) => {
			const icon = await librariesService.getIcon(params.libraryId);

			const responseHeaders = headersFromRecord(set.headers);
			responseHeaders.set("Content-Security-Policy", LIBRARY_ICON_CSP);
			responseHeaders.set("X-Content-Type-Options", "nosniff");

			return binaryFileResponse(icon.file, icon.contentType, LIBRARY_ICON_CACHE_CONTROL, request.headers.get("if-none-match"), {
				headers: responseHeaders,
				ifModifiedSince: request.headers.get("if-modified-since"),
				lastModifiedMs: icon.file.lastModified,
			});
		},
		{
			params: LibraryIdParams,
			query: t.Object({ v: t.Optional(t.String({ maxLength: 64 })) }),
			response: { 400: "error.response", ...BinaryNotModifiedSchema, ...ROUTE_ERRORS.NOT_FOUND },
			detail: {
				operationId: "getLibraryIcon",
				summary: "Read a library icon",
				description:
					"The uploaded icon of the library, with its content type. Any signed-in user who can see the library may read it. `v` is the icon value, so a replaced icon is not served from cache. 404 when the library has no uploaded icon.",
			},
		},
	)
	.delete(
		"/:libraryId/icon",
		async ({ params, user, request, set }) => {
			await librariesService.removeIcon(params.libraryId, actorContext({ user, request }));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("library-icon-remove", 10),
			adminOnly: true,
			params: LibraryIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteLibraryIcon",
				summary: "Remove the uploaded icon; the library falls back to the default icon of its type",
				description: "Remove the uploaded icon; the library falls back to the default icon of its type.",
			},
		},
	)
	.post(
		"/:libraryId/scan",
		async ({ params, status, user, request }) =>
			status(202, await librariesService.scan(params.libraryId, actorContext({ user, request }))),
		{
			adminOnly: true,
			rateLimit: routeLimit("library-scan", 30),
			params: LibraryIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 202: OperationQueuedResponseSchema },
			detail: {
				operationId: "scanLibrary",
				summary: "Manually trigger a scan of the library's paths",
				description:
					"Manually trigger a scan of the library's paths. A positive `scanTimeoutMinutes` caps the run; null or zero uses the server default. On timeout the operation ends in `timed_out`, already queued ingest jobs continue, and the next scan resumes the unfinished enqueue phase.",
			},
		},
	)
	.post(
		"/:libraryId/paths/:pathId/scan",
		async ({ params, status, user, request }) =>
			status(202, await librariesService.scanPath(params.libraryId, params.pathId, actorContext({ user, request }))),
		{
			adminOnly: true,
			rateLimit: routeLimit("library-scan", 30),
			params: LibraryPathParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 202: OperationQueuedResponseSchema },
			detail: {
				operationId: "scanLibraryPath",
				summary: "Manually trigger a scan of one configured library path",
				description: "Manually trigger a scan of one configured library path.",
			},
		},
	);
