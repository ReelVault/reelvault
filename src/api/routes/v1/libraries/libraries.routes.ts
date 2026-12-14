import {
	CreateLibrarySchema,
	LibraryByIdResponseSchema,
	LibraryDetailSchema,
	LibraryFiltersSchema,
	LibraryIconResponseSchema,
	LibraryImageResponseSchema,
	LibraryListItemSchema,
	LibraryScanAllResponseSchema,
	LibraryScanCancelResponseSchema,
	LibrarySortingSchema,
	LibraryWithRelationsSchema,
	OperationQueuedResponseSchema,
	PageResponseSchema,
	UpdateLibrarySchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cacheControlFor, cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import {
	BinaryNotModifiedSchema,
	commonModel,
	FieldsSchema,
	includeFieldSchema,
	listQuerySchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common/common.schema";
import { LibraryIdParams, LibraryPathParams } from "@/api/schemas/common/route-params.schema";
import { LibraryScanProgressWithCountersSchema } from "@/api/schemas/libraries/library-scan.schema";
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
import { isRecord } from "@/utils/types/type.utils";

// The icon is a user-supplied file: no script, and no content from outside the response.
const LIBRARY_ICON_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
// The icon has no version of its own in the URL, so a client reloads it on every view and a 304 answers when the ETag still matches.
const LIBRARY_ICON_CACHE_CONTROL = cacheControlFor({ maxAge: 0, private: true });

const LIBRARY_INCLUDES = ["actions", "scan", "health", "paths"] as const;
const LIBRARY_INCLUDE_NAMES: ReadonlySet<string> = new Set(LIBRARY_INCLUDES);

/** Relation and stats keys the service read carries that are not part of the core row or any include fragment. */
/** Keys the read carries beyond the core row: dropped unless the caller's `fields` projection names them. */
const NON_CORE_LIBRARY_KEYS = [
	"sortOrder",
	"mediaFiles",
	"totalMediaFiles",
	"totalSize",
	"mediaFileCount",
	"providerPriorities",
	"scanTimeoutMinutes",
] as const;

/** Keys that never ride the core answer, projected or not. */
const ALWAYS_DROPPED_LIBRARY_KEYS = ["siblings"] as const;

/** The stats keys pruned from the core answer unless `fields` names them. */
const LIBRARY_STAT_KEYS = ["totalMediaFiles", "totalSize", "mediaFileCount"] as const;

/** The field names of a projection, so a non-core key the caller asked for is kept. */
function requestedFields(fields: string | undefined): ReadonlySet<string> {
	return new Set((fields ?? "").split(",").map((field) => field.trim()));
}

/** Drops every non-core key the projection did not ask for. */
function pruneLibraryRow(row: Record<string, unknown>, requested: ReadonlySet<string>): void {
	for (const key of NON_CORE_LIBRARY_KEYS) {
		if (!requested.has(key)) Reflect.deleteProperty(row, key);
	}
	for (const key of ALWAYS_DROPPED_LIBRARY_KEYS) Reflect.deleteProperty(row, key);
}

/**
 * The shared `include` query: at most four names. The names themselves are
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

/**
 * The by-id response: the SDK core-plus-includes shape, with the scan in the
 * dedicated route's with-counters form. An explicit `siblings=true` answers
 * the full detail as before, so the relations shape and `siblings` ride along.
 */
const LibraryByIdResponseWithCountersSchema = t.Object({
	...LibraryByIdResponseSchema.properties,
	...LibraryWithRelationsSchema.properties,
	scan: t.Optional(t.Union([LibraryScanProgressWithCountersSchema, t.Null()])),
	siblings: t.Optional(t.Array(LibraryWithRelationsSchema)),
});

/** The list response: the SDK list-item row, with the scan in the with-counters form. */
const LibraryListItemWithCountersSchema = t.Object({
	...LibraryListItemSchema.properties,
	scan: t.Optional(t.Union([LibraryScanProgressWithCountersSchema, t.Null()])),
});

type LibraryScanProgressEntry = Awaited<ReturnType<typeof librariesService.getScanProgress>>["data"][number];
type LibraryHealthEntry = Awaited<ReturnType<typeof librariesService.getHealth>>["data"][number];

/** The current scans and path health, fetched once and mapped by library id, each only when asked for. */
async function libraryFragmentMaps(included: ReadonlySet<string>): Promise<{
	scanByLibraryId: Map<string, LibraryScanProgressEntry>;
	healthByLibraryId: Map<string, LibraryHealthEntry>;
}> {
	const scanProgressPromise = included.has("scan") ? librariesService.getScanProgress() : undefined;
	const healthPromise = included.has("health") ? librariesService.getHealth() : undefined;
	const [scanProgress, health] = await Promise.all([scanProgressPromise, healthPromise]);

	return {
		scanByLibraryId: new Map((scanProgress?.data ?? []).map((scan) => [scan.libraryId, scan])),
		healthByLibraryId: new Map((health?.data ?? []).map((item) => [item.libraryId, item])),
	};
}

/**
 * A fragment read's outcome carried as a value. The detail route starts its fragments beside the
 * core read, whose error keeps precedence: a missing library answers 404 even when a fragment read
 * fails, so the core read is awaited first and only a started outcome is inspected afterwards.
 */
type FragmentOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settled<T>(promise: Promise<T>): Promise<FragmentOutcome<T>> {
	return promise.then(
		(value): FragmentOutcome<T> => ({ ok: true, value }),
		(error: unknown): FragmentOutcome<T> => ({ ok: false, error }),
	);
}

/**
 * One list row answers the core library row, restoring each fragment only on
 * request — the shape the by-id route answers for one library.
 */
interface LibraryListRowOptions {
	included: ReadonlySet<string>;
	requested: ReadonlySet<string>;
	scanByLibraryId: ReadonlyMap<string, LibraryScanProgressEntry>;
	healthByLibraryId: ReadonlyMap<string, LibraryHealthEntry>;
	actions: ReturnType<typeof libraryActions> | undefined;
}

type LibraryListRow = (typeof LibraryListItemWithCountersSchema)["static"];
type LibraryPageRow = Awaited<ReturnType<typeof librariesService.getAll>>["data"][number];

function libraryListRow(entity: LibraryPageRow, options: LibraryListRowOptions): LibraryListRow {
	const { included, requested, scanByLibraryId, healthByLibraryId, actions } = options;

	const result = { ...entity };

	pruneLibraryRow(result, requested);
	if (!included.has("paths")) Reflect.deleteProperty(result, "paths");
	if (!included.has("actions")) Reflect.deleteProperty(result, "actions");

	const fragment: Pick<LibraryListRow, "scan" | "health"> = {};

	if (included.has("scan")) fragment.scan = scanByLibraryId.get(entity.id) ?? null;
	if (included.has("health")) {
		const entry = healthByLibraryId.get(entity.id);

		if (entry) fragment.health = entry;
	}

	return { ...result, ...(actions === undefined ? {} : { actions }), ...fragment };
}

export const librariesRoutes = new Elysia({
	prefix: "/libraries",
	tags: ["Libraries"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"library.schema": LibraryDetailSchema,
		"library.by-id.schema": LibraryByIdResponseWithCountersSchema,
		"libraries.paginated.schema": PageResponseSchema(LibraryListItemWithCountersSchema),
		"libraries.create.body": CreateLibrarySchema,
		"libraries.update.body": UpdateLibrarySchema,
		"libraries.order.body": t.Object({ libraryIds: t.Array(t.String({ minLength: 1 })) }),
	})
	.guard({ auth: true })
	.get(
		"/",
		async ({ query, user, profile }) => {
			const included = parseMetadataIncludes(query.include, LIBRARY_INCLUDE_NAMES);
			const requested = requestedFields(query.fields);
			const keepPaths = included.has("paths");
			const keepStats = LIBRARY_STAT_KEYS.some((key) => requested.has(key));
			const [page, { scanByLibraryId, healthByLibraryId }] = await Promise.all([
				librariesService.getAll(query, { skipPaths: !keepPaths, skipStats: !(keepPaths || keepStats) }),
				libraryFragmentMaps(included),
			]);
			let actions: ReturnType<typeof libraryActions> | undefined;

			if (included.has("actions")) actions = libraryActions(toResourceActionContext(user, profile, serverCapabilitiesService.get()));
			const data = page.data.map((entity) => libraryListRow(entity, { included, requested, scanByLibraryId, healthByLibraryId, actions }));

			return { ...page, data };
		},
		{
			query: LibraryListQuerySchema,
			response: { ...ROUTE_ERRORS.AUTH, 200: "libraries.paginated.schema" },
			// Home-screen staple; stats/paths already have 60 s server caches, this
			// trims repeat HTTP work. Library mutations bust it via the short TTL.
			...cached({ maxAge: 15, private: true }),
			detail: {
				operationId: "listLibraries",
				summary: "Retrieve a paginated list of all media libraries defined in the system",
				description:
					"Retrieve a paginated list of all media libraries defined in the system. Each row is the library row by default; `fields` projects the row, and `include` adds the actions the caller may run (`actions`), its current scan progress (`scan`, null when no scan is queued or running), its path health (`health`) or its paths (`paths`). An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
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
		async ({ params, query, user, profile }) => {
			const included = parseMetadataIncludes(query.include, LIBRARY_INCLUDE_NAMES);
			const requested = requestedFields(query.fields);
			const withSiblings = query.siblings === true;
			// The scan and health fragments need only the library id, so they start beside the core
			// read instead of after it; their outcomes are inspected only once the core read has
			// answered, which keeps a missing library's 404 ahead of any fragment failure.
			const scanOutcomePromise = included.has("scan") ? settled(librariesService.getScanProgress()) : undefined;
			const healthOutcomePromise = included.has("health") ? settled(librariesService.getHealthForLibrary(params.libraryId)) : undefined;
			const keepPaths = included.has("paths");
			const keepStats = LIBRARY_STAT_KEYS.some((key) => requested.has(key));
			let loadOptions: Parameters<typeof librariesService.getById>[2];
			if (withSiblings) {
				loadOptions = { siblings: true };
			} else {
				loadOptions = {
					skipPaths: !keepPaths,
					skipStats: !(keepPaths || keepStats),
					skipProviderPriorities: !requested.has("providerPriorities"),
				};
			}
			const entity = await librariesService.getById(
				params.libraryId,
				query,
				loadOptions,
				toResourceActionContext(user, profile, serverCapabilitiesService.get()),
			);

			if (!isRecord(entity)) return entity;

			const fragments: Pick<(typeof LibraryByIdResponseWithCountersSchema)["static"], "scan" | "health"> = {};

			if (scanOutcomePromise) {
				const scanOutcome = await scanOutcomePromise;
				if (!scanOutcome.ok) throw scanOutcome.error;
				fragments.scan = scanOutcome.value.data.find((scan) => scan.libraryId === params.libraryId) ?? null;
			}
			if (healthOutcomePromise) {
				const healthOutcome = await healthOutcomePromise;
				if (!healthOutcome.ok) throw healthOutcome.error;
				if (healthOutcome.value) fragments.health = healthOutcome.value;
			}

			// An explicit `siblings=true` keeps the full detail answer it always had;
			// otherwise this route alone answers the core row, restoring each fragment
			// only on request (the service keeps its full shape for other callers).
			if (withSiblings) return { ...entity, ...fragments };

			const result = { ...entity };

			pruneLibraryRow(result, requested);
			if (!included.has("actions")) Reflect.deleteProperty(result, "actions");
			if (!included.has("paths")) Reflect.deleteProperty(result, "paths");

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
					"Retrieve information about a specific library by its ID. The response is the library row by default; `fields` projects the row, and `include` adds the actions the caller may run (`actions`), its current scan progress (`scan`, null when no scan is queued or running), its path health (`health`) or its paths (`paths`). An unknown include value answers 400 `validation.invalid_include`. An explicit `siblings=true` answers the full detail including every other library.",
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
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
			response: { ...BinaryNotModifiedSchema, ...ROUTE_ERRORS.NOT_FOUND },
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 202: OperationQueuedResponseSchema },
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
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 202: OperationQueuedResponseSchema },
			detail: {
				operationId: "scanLibraryPath",
				summary: "Manually trigger a scan of one configured library path",
				description: "Manually trigger a scan of one configured library path.",
			},
		},
	);
