import {
	BulkRefreshIdsBodySchema,
	type BulkResult,
	BulkResultSchema,
	CatalogRefreshBodySchema,
	type Page,
	PageResponseSchema,
} from "@reelvault/sdk/common";
import type { Static, TObject, TSchema, TString } from "@sinclair/typebox";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import {
	commonModel,
	cursorListQuerySchema,
	FieldsSchema,
	includeFieldSchema,
	type PaginationSchema,
	projectedResponseSchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common/common.schema";
import { type ResourceActionContext, toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { assertPresent } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

/**
 * Shared route shape for the single-id catalog resources (genres, keywords,
 * seasons, collections, companies, people, episodes): authenticated paginated
 * list + projected detail, both served through the response cache. Callers add
 * their extra admin routes as chained `.post()`/`.get()` calls — the returned
 * instance already carries the auth guard.
 */

type CatalogListQuery<TFilters extends TSchema, TSorting extends TSchema> = Static<typeof PaginationSchema> &
	Static<typeof FieldsSchema> &
	Static<TFilters> &
	Static<TSorting>;

interface CatalogResourceService<TFilters extends TSchema, TSorting extends TSchema> {
	getAll(query: CatalogListQuery<TFilters, TSorting>, included?: ReadonlySet<string>, profileId?: string): Promise<unknown>;
	getById(
		id: string,
		query: Static<typeof FieldsSchema>,
		actionContext?: ResourceActionContext,
		included?: ReadonlySet<string>,
		profileId?: string,
	): Promise<unknown>;
}

/** The on-demand refresh routes of a catalog resource. */
export interface CatalogResourceRefresh {
	/** Refreshes one entity by id. */
	refresh: (id: string) => Promise<unknown>;
	/** Forces a fresh thumbnail for one entity. */
	refreshImage: (id: string) => Promise<unknown>;
	/** Refreshes many entities, one by one. */
	refreshMany: (ids: string[]) => Promise<BulkResult>;
	/** The route descriptions, which name the resource in prose. */
	descriptions: { refresh: string; refreshMany: string };
	/** The route summaries, one imperative sentence each. */
	summaries: { refresh: string; refreshMany: string };
	/** The route operation ids, equal to the SDK method names. */
	operationIds: { refresh: string; refreshMany: string };
}

/** The caller facts a detail-include augmentation may read. */
export interface DetailIncludeContext {
	profileId: string | undefined;
	actionContext: ResourceActionContext;
}

/** The fragments one row's includes asked for, synchronously or asynchronously. */
type IncludeAugment = (
	row: unknown,
	included: ReadonlySet<string>,
	context: DetailIncludeContext,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

/**
 * Opt-in fragments for the by-id route: the route accepts `include`, an unknown
 * name answers 400 `validation.invalid_include`, and `augment` supplies the
 * fragments that were asked for. Resources that do not declare this keep the
 * plain fields query and full-row response.
 */
export interface DetailIncludes {
	/** The `include` names the detail route accepts. */
	names: readonly string[];
	/** Entity keys removed from the answer unless the matching include was asked for. */
	prune?: readonly string[] | undefined;
	/** Detail response schema (core plus the optional fragments) replacing `entity` for the by-id read. */
	response?: TSchema | undefined;
	/** The fragments to merge into the pruned entity for the includes that were asked for. */
	augment: IncludeAugment;
}

/**
 * Opt-in fragments for the list route: the route accepts `include`, an unknown
 * name answers 400 `validation.invalid_include`, and each row is pruned and
 * augmented like the by-id route. Resources that do not declare this keep the
 * plain list query and the full-row list model.
 */
export interface ListIncludes {
	/** The `include` names the list route accepts. */
	names: readonly string[];
	/** Entity keys removed from each row unless the matching include was asked for. */
	prune?: readonly string[] | undefined;
	/** List-row response schema (core plus the optional fragments) replacing `entity` for the list read. */
	response: TSchema;
	/** The fragments to merge into each pruned row for the includes that were asked for. */
	augment?: IncludeAugment | undefined;
	/**
	 * One batch read for the whole page: fragments keyed by row id, merged in before the
	 * per-row `augment`. Resources use it for includes that would otherwise cost a query
	 * per row (state of many episodes, images of many rows).
	 */
	batchAugment?: BatchIncludeAugment | undefined;
}

/** The fragments of a whole page, keyed by row id. */
type BatchIncludeAugment = (
	rows: ReadonlyArray<Record<string, unknown>>,
	included: ReadonlySet<string>,
	context: DetailIncludeContext,
) => Promise<Map<string, Record<string, unknown>>>;

export interface CatalogResourceRoutesOptions<TFilters extends TSchema, TSorting extends TSchema> {
	prefix: string;
	tag: string;
	/** Singular model stem: `genre` → `genre.schema` + `genres.paginated.schema`. */
	name: string;
	service: CatalogResourceService<TFilters, TSorting>;
	entity: TSchema;
	filters: TFilters;
	sorting: TSorting;
	params: TObject<Record<string, TString>>;
	cacheMaxAge: { list: number; detail: number };
	descriptions: { list: string; detail: string };
	/** The route summaries, one imperative sentence each. */
	summaries: { list: string; detail: string };
	/** The route operation ids, equal to the SDK method names. */
	operationIds: { list: string; detail: string };
	detailIncludes?: DetailIncludes | undefined;
	listIncludes?: ListIncludes | undefined;
}

/**
 * The `include` field of a resource with includes: at most as many names as
 * the resource declares. The names themselves are checked by the handler, so
 * an unknown one answers `validation.invalid_include` instead of a schema error.
 */
function includeObjectSchema(names: readonly string[]) {
	return t.Object({
		include: includeFieldSchema(Math.max(1, names.length)),
	});
}

/** The by-id query of a resource with detail includes: `fields` plus `include`. */
function detailIncludeQuerySchema(names: readonly string[]) {
	return t.Composite([FieldsSchema, includeObjectSchema(names)]);
}

/** The list query of a resource with list includes: the cursor list query plus `include`. */
function listIncludeQuerySchema<TFilters extends TSchema, TSorting extends TSchema>(
	names: readonly string[],
	filters: TFilters,
	sorting: TSorting,
) {
	return t.Composite([cursorListQuerySchema({ filters, sorting }), includeObjectSchema(names)]);
}

/** True when a value performs the Promise protocol — a plain fragment record does not. */
function isThenable(value: Record<string, unknown> | Promise<Record<string, unknown>>): value is Promise<Record<string, unknown>> {
	return typeof Reflect.get(value, "then") === "function";
}

/** Merges the fragments into the pruned base, skipping the second object when the augment added nothing. */
function mergeFragments(base: Record<string, unknown>, fragments: Record<string, unknown>): Record<string, unknown> {
	if (Object.keys(fragments).length === 0) return base;

	return { ...base, ...fragments };
}

/** Prunes one entity row and merges the fragments its includes asked for, synchronously when the augment is synchronous. */
function withRowIncludes(
	row: Record<string, unknown>,
	includes: {
		prune?: readonly string[] | undefined;
		augment?: IncludeAugment | undefined;
	},
	included: ReadonlySet<string>,
	context: DetailIncludeContext,
): Record<string, unknown> | Promise<Record<string, unknown>> {
	const base: Record<string, unknown> = { ...row };
	for (const key of includes.prune ?? []) {
		if (!included.has(key)) Reflect.deleteProperty(base, key);
	}
	const augment = includes.augment;
	if (!augment) return base;

	const fragments = augment(row, included, context);
	if (isThenable(fragments)) {
		return fragments.then((resolved) => mergeFragments(base, resolved));
	}

	return mergeFragments(base, fragments);
}

/** The raw `include` value of a detail query, narrowed without assuming the route's inferred query type. */
function includeNamesOf(query: unknown): string | string[] | undefined {
	if (!isRecord(query)) return undefined;

	const include = query.include;
	if (typeof include === "string") return include;
	if (Array.isArray(include)) return include.filter((name): name is string => typeof name === "string");

	return undefined;
}

function paramKeyFor(params: TObject<Record<string, TString>>): string {
	const [key] = Object.keys(params.properties);
	assertPresent(key, "Catalog resource route requires one id parameter");
	return key;
}

export function createCatalogResourceRoutes<TFilters extends TSchema, TSorting extends TSchema>(
	options: CatalogResourceRoutesOptions<TFilters, TSorting>,
) {
	const paramKey = paramKeyFor(options.params);
	const detailModel = `${options.name}.schema`;
	const paginatedModel = `${options.prefix.slice(1)}.paginated.schema`;
	const detailIncludes = options.detailIncludes;
	const detailIncludeNames = detailIncludes ? new Set(detailIncludes.names) : undefined;
	const detailIncludeQuery = detailIncludes ? detailIncludeQuerySchema(detailIncludes.names) : undefined;
	const listIncludes = options.listIncludes;
	const listIncludeNames = listIncludes ? new Set(listIncludes.names) : undefined;
	const listIncludeQuery = listIncludes ? listIncludeQuerySchema(listIncludes.names, options.filters, options.sorting) : undefined;

	return new Elysia({ prefix: options.prefix, tags: [options.tag] })
		.use(commonModel)
		.use(authMiddleware)
		.model({
			// Projected reads (`fields=id`) omit core fields the full-row schema requires,
			// so the response schemas accept any projection of the row.
			[detailModel]: t.Unsafe<Static<typeof options.entity>>(projectedResponseSchema(detailIncludes?.response ?? options.entity)),
			[paginatedModel]: t.Unsafe<Page<Static<typeof options.entity>>>(
				PageResponseSchema(projectedResponseSchema(listIncludes?.response ?? options.entity)),
			),
		})
		.guard({ auth: true, profileUnlessOpenAccount: true })
		.get(
			"/",
			async ({ query, user, profile, apiKey }) => {
				if (!(listIncludes && listIncludeNames)) return await options.service.getAll(query, undefined, profile?.id);

				const included = parseMetadataIncludes(includeNamesOf(query), listIncludeNames);
				const page = await options.service.getAll(query, included, profile?.id);
				if (!(isRecord(page) && Array.isArray(page.data))) return page;

				const actionContext = toResourceActionContext(
					user,
					profile,
					serverCapabilitiesService.get(),
					await resolveProfilePolicy(profile?.id),
					apiKey?.scope,
				);
				const context: DetailIncludeContext = { profileId: profile?.id, actionContext };
				let batched: Map<string, Record<string, unknown>> | undefined;
				if (listIncludes.batchAugment) {
					batched = await listIncludes.batchAugment(page.data.filter(isRecord), included, context);
				}
				const data = await Promise.all(
					page.data.map((row: unknown) => {
						if (!isRecord(row)) return row;
						const extra = typeof row.id === "string" ? batched?.get(row.id) : undefined;

						try {
							return withRowIncludes(extra === undefined ? row : { ...row, ...extra }, listIncludes, included, context);
						} catch (error) {
							// A synchronous failure joins the list as a rejected row, like an
							// asynchronous one: every row's augment still runs and the page
							// is refused with the first failure.
							return Promise.try(() => {
								throw error;
							});
						}
					}),
				);

				return { ...page, data };
			},
			{
				query: listIncludeQuery ?? cursorListQuerySchema({ filters: options.filters, sorting: options.sorting }),
				response: { ...(listIncludes ? ROUTE_ERRORS.VALIDATED : ROUTE_ERRORS.AUTH), 200: paginatedModel },
				...cached({ maxAge: options.cacheMaxAge.list, private: true }),
				detail: { operationId: options.operationIds.list, summary: options.summaries.list, description: options.descriptions.list },
			},
		)
		.get(
			`/:${paramKey}`,
			async ({ params, query, user, profile, apiKey }) => {
				const id = params[paramKey];
				assertPresent(id, "Catalog resource route id is missing");
				const actionContext = toResourceActionContext(
					user,
					profile,
					serverCapabilitiesService.get(),
					await resolveProfilePolicy(profile?.id),
					apiKey?.scope,
				);
				const included =
					detailIncludes && detailIncludeNames ? parseMetadataIncludes(includeNamesOf(query), detailIncludeNames) : undefined;
				const entity = await options.service.getById(id, query, actionContext, included, profile?.id);

				if (!detailIncludes || included === undefined || !isRecord(entity)) return entity;

				return await withRowIncludes(entity, detailIncludes, included, { profileId: profile?.id, actionContext });
			},
			{
				params: options.params,
				query: detailIncludeQuery ?? "fields.schema",
				response: { ...(detailIncludes ? ROUTE_ERRORS.VALIDATED_NOT_FOUND : ROUTE_ERRORS.NOT_FOUND), 200: detailModel },
				...cached({ maxAge: options.cacheMaxAge.detail, private: true }),
				detail: { operationId: options.operationIds.detail, summary: options.summaries.detail, description: options.descriptions.detail },
			},
		);
}

/**
 * The same shape plus the on-demand refresh routes, for the resources whose
 * metadata can be refreshed from the admin panel.
 */
export function createRefreshableCatalogResourceRoutes<TFilters extends TSchema, TSorting extends TSchema>(
	options: CatalogResourceRoutesOptions<TFilters, TSorting> & { refresh: CatalogResourceRefresh },
) {
	const paramKey = paramKeyFor(options.params);
	const detailModel = `${options.name}.schema`;
	const { refresh, refreshImage, refreshMany, descriptions, summaries, operationIds } = options.refresh;

	return createCatalogResourceRoutes(options)
		.post(
			`/:${paramKey}/refresh`,
			async ({ params, body }) => {
				const id = params[paramKey];
				assertPresent(id, "Catalog resource route id is missing");
				if (body.scope === "images") return await refreshImage(id);
				return await refresh(id);
			},
			{
				adminOnly: true,
				rateLimit: routeLimit(`${options.name}-refresh`, 30),
				params: options.params,
				body: CatalogRefreshBodySchema,
				response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: detailModel },
				detail: { operationId: operationIds.refresh, summary: summaries.refresh, description: descriptions.refresh },
			},
		)
		.post("/bulk-refresh", async ({ body }) => await refreshMany(body.ids), {
			adminOnly: true,
			rateLimit: routeLimit(`${options.name}-bulk-refresh`, 30),
			body: BulkRefreshIdsBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: BulkResultSchema },
			detail: { operationId: operationIds.refreshMany, summary: summaries.refreshMany, description: descriptions.refreshMany },
		});
}
