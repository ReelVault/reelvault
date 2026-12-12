import {
	CreateLibrarySchema,
	LibraryDetailSchema,
	LibraryFiltersSchema,
	LibraryHealthResponseSchema,
	LibraryIconResponseSchema,
	LibraryImageResponseSchema,
	LibraryScanAllResponseSchema,
	LibraryScanCancelResponseSchema,
	LibrarySortingSchema,
	LibraryWithRelationsSchema,
	OperationQueuedResponseSchema,
	PaginatedResponseSchema,
	ProjectedResponseSchema,
	UpdateLibrarySchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cacheControlFor, cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { BinaryNotModifiedSchema, commonModel, FieldsSchema, listQuerySchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { LibraryIdParams, LibraryPathParams } from "@/api/schemas/common/route-params.schema";
import { LibraryScanProgressWithCountersResponseSchema } from "@/api/schemas/libraries/library-scan.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { binaryFileResponse } from "@/api/utils/binary-response.utils";
import { headersFromRecord } from "@/api/utils/http-response.utils";
import { MAX_REQUEST_BODY_BYTES } from "@/config/server/server.constants";
import { sidecarAssetsService } from "@/modules/metadata-sidecars/sidecar-assets.service";
import { toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { librariesService } from "@/services/libraries/libraries.service";
import { LIBRARY_ICON_MAX_BYTES } from "@/services/libraries/library-icon.utils";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";

// The icon is a user-supplied file: no script, and no content from outside the response.
const LIBRARY_ICON_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
// The icon has no version of its own in the URL, so a client reloads it on every view and a 304 answers when the ETag still matches.
const LIBRARY_ICON_CACHE_CONTROL = cacheControlFor({ maxAge: 0, private: true });

export const librariesRoutes = new Elysia({
	prefix: "/libraries",
	tags: ["Libraries"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"library.schema": ProjectedResponseSchema(LibraryDetailSchema),
		"libraries.paginated.schema": PaginatedResponseSchema(ProjectedResponseSchema(LibraryWithRelationsSchema)),
		"libraries.create.body": CreateLibrarySchema,
		"libraries.update.body": UpdateLibrarySchema,
		"libraries.order.body": t.Object({ libraryIds: t.Array(t.String({ minLength: 1 })) }),
	})
	.guard({ auth: true })
	.get("/scan-progress", async () => await librariesService.getScanProgress(), {
		adminOnly: true,
		rateLimit: routeLimit("library-scan-progress", 120),
		response: { ...ROUTE_ERRORS.ADMIN, 200: LibraryScanProgressWithCountersResponseSchema },
		detail: {
			description:
				"Each library with a queued or running scan, its phase and its per-file counters. A library-level deadline ends the scan in `timed_out` with the counters reached so far. The percent is null while the scan discovers files; afterwards it is the share of the enqueued work already handed to the queues.",
		},
	})
	.get("/health", async () => await librariesService.getHealth(), {
		adminOnly: true,
		rateLimit: routeLimit("library-health", 30),
		response: { ...ROUTE_ERRORS.ADMIN, 200: LibraryHealthResponseSchema },
		detail: {
			description:
				"Each library's paths as they are now: whether the path exists on disk, whether the filesystem watcher covers it, and when the library was last scanned.",
		},
	})
	.get("/", async ({ query }) => await librariesService.getAll(query), {
		query: listQuerySchema({ filters: LibraryFiltersSchema, sorting: LibrarySortingSchema }),
		response: { ...ROUTE_ERRORS.AUTH, 200: "libraries.paginated.schema" },
		// Home-screen staple; stats/paths already have 60 s server caches, this
		// trims repeat HTTP work. Library mutations bust it via the short TTL.
		...cached({ maxAge: 15, private: true }),
		detail: {
			description: "Retrieve a paginated list of all media libraries defined in the system.",
		},
	})
	.post(
		"/",
		async ({ body, query, user, request, status }) =>
			status(201, await librariesService.create(body, query, actorContext({ user, request }))),
		{
			rateLimit: routeLimit("library-create", 10),
			adminOnly: true,
			body: "libraries.create.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 201: "library.schema" },
			detail: {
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
				description:
					"Set the order every client lists the libraries in. Name each library exactly once, in the new order: each library's position becomes its sort order. A list that repeats, omits or invents a library is refused.",
			},
		},
	)
	.get(
		"/:libraryId",
		async ({ params, query, user, profile }) =>
			await librariesService.getById(
				params.libraryId,
				query,
				{ siblings: query.siblings === true },
				toResourceActionContext(user, profile, serverCapabilitiesService.get()),
			),
		{
			params: LibraryIdParams,
			query: t.Composite([t.Object({ siblings: t.Optional(t.BooleanString()) }), FieldsSchema]),
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "library.schema" },
			...cached({ maxAge: 15, private: true }),
			detail: {
				description: "Retrieve information about a specific library by its ID. Add ?siblings=true to include all libraries.",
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: LibraryScanCancelResponseSchema },
			detail: {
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
			...ROUTE_ERRORS.ADMIN_NOT_FOUND,
			200: t.Array(t.Object({ path: t.String(), fileName: t.String(), reason: t.String() })),
		},
		detail: { description: "List ignored local sidecar assets inside configured library roots." },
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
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
				description:
					"Upload a PNG, WebP, JPEG or SVG icon for the library, up to 256 KB, replacing its previous uploaded icon. The reply carries the stored `icon` value.",
			},
		},
	)
	.get(
		"/:libraryId/icon",
		async ({ params, headers, set }) => {
			const icon = await librariesService.getIcon(params.libraryId);

			const responseHeaders = headersFromRecord(set.headers);
			responseHeaders.set("Content-Security-Policy", LIBRARY_ICON_CSP);
			responseHeaders.set("X-Content-Type-Options", "nosniff");

			return binaryFileResponse(icon.file, icon.contentType, LIBRARY_ICON_CACHE_CONTROL, headers["if-none-match"], {
				headers: responseHeaders,
				ifModifiedSince: headers["if-modified-since"],
				lastModifiedMs: icon.file.lastModified,
			});
		},
		{
			params: LibraryIdParams,
			query: t.Object({ v: t.Optional(t.String({ maxLength: 64 })) }),
			response: { ...BinaryNotModifiedSchema, ...ROUTE_ERRORS.NOT_FOUND },
			detail: {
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 202: OperationQueuedResponseSchema },
			detail: {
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 202: OperationQueuedResponseSchema },
			detail: {
				description: "Manually trigger a scan of one configured library path.",
			},
		},
	);
