import {
	CreateLibrarySchema,
	LibraryDetailSchema,
	LibraryFiltersSchema,
	LibraryHealthResponseSchema,
	LibraryImageResponseSchema,
	LibraryScanAllResponseSchema,
	LibraryScanCancelResponseSchema,
	LibrarySortingSchema,
	LibraryWithRelationsSchema,
	OperationQueuedResponseSchema,
	PaginatedResponseSchema,
	ProjectedResponseSchema,
	SuccessResponseSchema,
	UpdateLibrarySchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/rate-limit.middleware";
import { cached } from "@/api/middleware/response-cache.middleware";
import { commonModel, FieldsSchema, listQuerySchema, ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { LibraryScanProgressWithCountersResponseSchema } from "@/api/schemas/library-scan.schema";
import { LibraryIdParams, LibraryPathParams } from "@/api/schemas/route-params.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { MAX_REQUEST_BODY_BYTES } from "@/config/server/server.constants";
import { sidecarAssetsService } from "@/modules/metadata-sidecars/sidecar-assets.service";
import { toResourceActionContext } from "@/services/auth/resource-actions.service";
import { librariesService } from "@/services/libraries/libraries.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";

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
			adminOnly: true,
			body: "libraries.create.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 201: "library.schema" },
			detail: {
				description: "Add a new media library with specified paths and content type.",
			},
		},
	)
	.put("/order", async ({ body }) => await librariesService.reorder(body.libraryIds), {
		adminOnly: true,
		body: "libraries.order.body",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: "success.response" },
		detail: {
			description:
				"Set the order every client lists the libraries in. Name each library exactly once, in the new order: each library's position becomes its sort order. A list that repeats, omits or invents a library is refused.",
		},
	})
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
	.post("/scan", async ({ status, user, request }) => status(202, await librariesService.scanAll(actorContext({ user, request }))), {
		adminOnly: true,
		rateLimit: routeLimit("library-scan-all", 10),
		response: { ...ROUTE_ERRORS.ADMIN, 202: LibraryScanAllResponseSchema },
		detail: {
			description: "Queue a scan of every library. The scans run one after another, in library order.",
		},
	})
	.post(
		"/:libraryId/scan/cancel",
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
	.get("/:libraryId/metadata-sidecars/assets", async ({ params }) => await sidecarAssetsService.getIgnoredAssets(params.libraryId), {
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
		async ({ params, user, request }) => await librariesService.delete(params.libraryId, actorContext({ user, request })),
		{
			adminOnly: true,
			params: LibraryIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "success.response" },
			detail: {
				description: "Permanently remove a library and its configuration from the system.",
			},
		},
	)
	.post(
		"/:libraryId/image",
		async ({ params, body, user, request }) =>
			await librariesService.uploadImage(params.libraryId, body.file, actorContext({ user, request })),
		{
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
		async ({ params, user, request }) => await librariesService.removeImage(params.libraryId, actorContext({ user, request })),
		{
			adminOnly: true,
			params: LibraryIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: SuccessResponseSchema },
			detail: {
				description: "Remove the library image; clients fall back to the library name's initials.",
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
