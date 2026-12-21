import { ApiErrorResponseSchema, SuccessResponseSchema } from "@reelvault/sdk/common";
import type { TSchema } from "@sinclair/typebox";
import Elysia, { t } from "elysia";

import { serverConstants } from "@/config/server/server.constants";
import { resolvePaginationInput } from "@/utils/http/pagination.utils";
import { clamp } from "@/utils/math/math.utils";
import { isRecord } from "@/utils/types/type.utils";

/** An integer query value clamped to `[minimum, maximum]`. A fraction such as `1.5` is refused, not clamped: it would reach the response unchanged. */
export function ClampedNumeric(minimum: number, maximum: number, options?: Parameters<typeof t.Integer>[0]) {
	return t
		.Transform(t.Integer({ ...options }))
		.Decode((value) => clamp(value, minimum, maximum))
		.Encode((value) => value);
}

/**
 * An integer query value bounded to `[minimum, maximum]`: a value outside the
 * range is refused with a validation error, never clamped — the server form of
 * the SDK's `BoundedInteger`, kept as a plain range-checked integer rather than
 * the SDK transform, whose decode errors the error middleware maps to a 400
 * (`validation.invalid_request`). The default applies when the value is
 * omitted; without one an omitted value stays absent for the handler.
 */
export function BoundedNumeric(minimum: number, maximum: number, defaultValue?: number) {
	return defaultValue === undefined ? t.Integer({ minimum, maximum }) : t.Integer({ minimum, maximum, default: defaultValue });
}

/** A pagination field decoded with the same resolver the repository parse uses. */
function PaginationNumeric(field: "page" | "limit", maximum: number, options?: { default?: number | undefined }) {
	const description = field === "page" ? "Page number, starting at 1." : "Maximum number of entries per page.";
	const integer = options?.default === undefined ? t.Integer({ description }) : t.Integer({ default: options.default, description });

	return t
		.Transform(integer)
		.Decode((value) =>
			resolvePaginationInput(field, value, {
				defaultPage: field === "page" ? options?.default : undefined,
				defaultLimit: field === "limit" ? options?.default : undefined,
				maxLimit: maximum,
			}),
		)
		.Encode((value) => value);
}

/** `page`/`limit` fields for routes that compose them with extra filters. */
export function paginationQueryFields(options?: {
	maxLimit?: number | undefined;
	defaultLimit?: number | undefined;
	defaultPage?: number | undefined;
}) {
	const maxLimit = options?.maxLimit ?? serverConstants.api.pagination.maxLimit;

	let page = PaginationNumeric("page", serverConstants.api.pagination.maxPage);
	if (options?.defaultPage !== undefined) {
		page = PaginationNumeric("page", serverConstants.api.pagination.maxPage, { default: options.defaultPage });
	}

	let limit = PaginationNumeric("limit", maxLimit);
	if (options?.defaultLimit !== undefined) {
		limit = PaginationNumeric("limit", maxLimit, { default: options.defaultLimit });
	}

	return { page: t.Optional(page), limit: t.Optional(limit) };
}

/** Offset pagination query — `page`/`limit` only; cursor endpoints use `CursorPaginationSchema`. */
export const PaginationSchema = t.Object(paginationQueryFields());

/** Standalone `page`/`limit` object with a route-specific cap. */
export function PaginationQuerySchema(options?: {
	maxLimit?: number | undefined;
	defaultLimit?: number | undefined;
	defaultPage?: number | undefined;
}) {
	return t.Object(paginationQueryFields(options));
}

/** Cursor-capable pagination query — only routes whose repository honors `cursor`. */
export const CursorPaginationSchema = t.Object({
	...paginationQueryFields(),
	cursor: t.Optional(
		t.String({ minLength: 1, maxLength: 512, description: "Opaque pagination cursor from a previous page's `nextCursor`." }),
	),
});

export const FieldsSchema = t.Object({
	fields: t.Optional(t.String({ maxLength: 2048, description: "Comma-separated field names to project; omitted means the full core." })),
});

const INCLUDE_NAME_PATTERN = "[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}";
const INCLUDE_NAME_MAX_LENGTH = 64;

/**
 * The shared `include` field: at most `maxNames` names, comma-separated or repeated. The names are
 * checked by the handler against the route's own set, so an unknown one answers
 * `validation.invalid_include` instead of a schema error.
 */
export function includeFieldSchema(maxNames: number, maxLength: number = maxNames * INCLUDE_NAME_MAX_LENGTH + (maxNames - 1)) {
	return t.Optional(
		t.Union(
			[
				t.String({ minLength: 1, maxLength, pattern: `^${INCLUDE_NAME_PATTERN}(,${INCLUDE_NAME_PATTERN}){0,${maxNames - 1}}$` }),
				t.Array(t.String({ minLength: 1, maxLength: INCLUDE_NAME_MAX_LENGTH, pattern: `^${INCLUDE_NAME_PATTERN}$` }), {
					maxItems: maxNames,
				}),
			],
			{ description: "Comma-separated opt-in fragments to add to the core response." },
		),
	);
}

/**
 * The response schema for a handler that returns a `Response` rather than
 * JSON. Elysia sends such a body as-is and never schema-validates it, so the
 * schema only has to accept anything — `t.Any()` is deliberate.
 */
export const BinaryResponseSchema = { 200: t.Any() } as const;

/** A binary response that may also answer 304 when the client already holds it. */
export const BinaryNotModifiedSchema = { 200: t.Any(), 304: t.Any() } as const;

/**
 * The query schema of a list route: pagination, field selection, filters and
 * sorting.
 *
 * The slot order is fixed so TypeBox keeps the literal property types, and the
 * field-selection slot is always present — a list route that drops it would
 * silently ignore `?fields=`.
 */
export function listQuerySchema<TFilters extends TSchema, TSorting extends TSchema>(options: { filters: TFilters; sorting: TSorting }) {
	return t.Composite([PaginationSchema, FieldsSchema, options.filters, options.sorting]);
}

/** The query schema of a cursor-paginated list route. */
export function cursorListQuerySchema<TFilters extends TSchema, TSorting extends TSchema>(options: {
	filters: TFilters;
	sorting: TSorting;
}) {
	return t.Composite([CursorPaginationSchema, FieldsSchema, options.filters, options.sorting]);
}

function isSchema(value: unknown): value is TSchema {
	return isRecord(value);
}

function projectedOptions(schema: TSchema): TSchema[] {
	const value: unknown = Reflect.get(schema, "anyOf") ?? Reflect.get(schema, "oneOf") ?? Reflect.get(schema, "allOf");

	return Array.isArray(value) ? value.filter((entry) => isSchema(entry)) : [];
}

/**
 * The response schema of a projected read (`?fields=`): every object property
 * at every depth becomes optional, so a projection naming one subfield (for
 * example `image.id`) validates, while the full-row answer still passes.
 * Array items and union members keep their shape; only optionality relaxes.
 */
export function projectedResponseSchema(schema: TSchema): TSchema {
	const kind: unknown = Reflect.get(schema, "type");

	if (kind === "object") {
		const properties: unknown = Reflect.get(schema, "properties");
		if (!isRecord(properties)) return schema;

		const projected: Record<string, TSchema> = {};
		for (const [key, value] of Object.entries(properties)) {
			if (isSchema(value)) projected[key] = t.Optional(projectedResponseSchema(value));
		}

		const additionalProperties: unknown = Reflect.get(schema, "additionalProperties");

		if (additionalProperties === false) return t.Object(projected, { additionalProperties: false });
		if (additionalProperties === true) return t.Object(projected, { additionalProperties: true });

		return t.Object(projected);
	}
	if (kind === "array") {
		const items: unknown = Reflect.get(schema, "items");

		return isSchema(items) ? t.Array(projectedResponseSchema(items)) : schema;
	}

	const options = projectedOptions(schema);
	if (options.length === 0) return schema;
	if (Reflect.get(schema, "allOf") !== undefined) return t.Intersect(options.map((option) => projectedResponseSchema(option)));

	return t.Union(options.map((option) => projectedResponseSchema(option)));
}

export const commonModel = new Elysia().model({
	"error.response": ApiErrorResponseSchema,
	"success.response": SuccessResponseSchema,
	"fields.schema": FieldsSchema,
});

/**
 * Shared error-status composites for route `response` blocks. Keyed by HTTP
 * status with the shared `"error.response"` model — spreading one of these
 * replaces the per-route repetition of the same error pairs.
 */
const ERROR_RESPONSE = "error.response";

export const ROUTE_ERRORS = {
	/** Authenticated route without other documented failures. */
	AUTH: { 401: ERROR_RESPONSE, 429: ERROR_RESPONSE },
	/** Auth exchange route: refused credentials, a refused account and rate limiting. */
	AUTH_LIMITED: { 401: ERROR_RESPONSE, 403: ERROR_RESPONSE, 429: ERROR_RESPONSE },
	/** Body-validated auth exchange route: validation, refused credentials and rate limiting. */
	VALIDATED_LIMITED: { 400: ERROR_RESPONSE, 401: ERROR_RESPONSE, 429: ERROR_RESPONSE },
	/** Admin route without other documented failures. */
	ADMIN: { 401: ERROR_RESPONSE, 403: ERROR_RESPONSE, 429: ERROR_RESPONSE },
	/** Authenticated route with a 404 (entity may not exist). */
	NOT_FOUND: { 401: ERROR_RESPONSE, 404: ERROR_RESPONSE, 429: ERROR_RESPONSE },
	/** Admin route with a 404. */
	ADMIN_NOT_FOUND: { 401: ERROR_RESPONSE, 403: ERROR_RESPONSE, 404: ERROR_RESPONSE, 429: ERROR_RESPONSE },
	/** Body-validated route without a 404. */
	VALIDATED: { 400: ERROR_RESPONSE, 401: ERROR_RESPONSE, 429: ERROR_RESPONSE },
	/** Body-validated route with a 404. */
	VALIDATED_NOT_FOUND: { 400: ERROR_RESPONSE, 401: ERROR_RESPONSE, 404: ERROR_RESPONSE, 429: ERROR_RESPONSE },
	/** Body-validated admin route without a 404. */
	VALIDATED_ADMIN: { 400: ERROR_RESPONSE, 401: ERROR_RESPONSE, 403: ERROR_RESPONSE, 429: ERROR_RESPONSE },
	/** Body-validated admin route with a 404. */
	VALIDATED_ADMIN_NOT_FOUND: {
		400: ERROR_RESPONSE,
		401: ERROR_RESPONSE,
		403: ERROR_RESPONSE,
		404: ERROR_RESPONSE,
		429: ERROR_RESPONSE,
	},
	/** Admin route with a 409 conflict (e.g. enable/disable state transitions). */
	ADMIN_CONFLICT: { 401: ERROR_RESPONSE, 403: ERROR_RESPONSE, 404: ERROR_RESPONSE, 409: ERROR_RESPONSE, 429: ERROR_RESPONSE },
	/** Profile-gated route with a 404 (entity may not exist or may belong to another profile). */
	FORBIDDEN_NOT_FOUND: { 401: ERROR_RESPONSE, 403: ERROR_RESPONSE, 404: ERROR_RESPONSE, 429: ERROR_RESPONSE },
	/** Profile-gated route with a 404 and a conflict. */
	FORBIDDEN_CONFLICT: {
		401: ERROR_RESPONSE,
		403: ERROR_RESPONSE,
		404: ERROR_RESPONSE,
		409: ERROR_RESPONSE,
		429: ERROR_RESPONSE,
	},
} as const;
