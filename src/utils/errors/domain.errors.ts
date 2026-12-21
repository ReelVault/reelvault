import { type ErrorCode, isErrorCode } from "@reelvault/sdk/common";

import { isNullish, isRecord } from "@/utils/types/type.utils";

/**
 * Coarse error categories. They map 1:1 to HTTP status codes and are used as the
 * default `code` when a call site does not provide a granular one. Every one of
 * them is itself a catalogued SDK `ErrorCode` (the `Extract` keeps that true at
 * compile time).
 */
export type DomainErrorCategory = Extract<
	ErrorCode,
	| "validation"
	| "unauthorized"
	| "forbidden"
	| "not_found"
	| "conflict"
	| "payload_too_large"
	| "timeout"
	| "too_many_requests"
	| "internal"
>;

/** Interpolation values the frontend uses to render a translated message. */
export type DomainErrorParams = Record<string, string | number | boolean | null | undefined>;

interface DomainErrorOptions extends ErrorOptions {
	/**
	 * Granular, stable machine code (e.g. `"profile.pin_invalid"`). The frontend
	 * translates this; it must never be a human sentence. Defaults to the
	 * category (`"not_found"`, …).
	 */
	code?: ErrorCode | undefined;
	/** Values interpolated into the frontend translation. */
	params?: DomainErrorParams | undefined;
	/** Extra structured context (never translated). */
	details?: unknown;
}

/**
 * The one expected/handled failure type. `category` picks the HTTP status and
 * `code` is the stable machine code clients translate: call sites write
 * `new DomainError("not_found", message, { code })`.
 *
 * `message` is a developer-facing diagnostic kept for server logs only — it is
 * deliberately NOT part of the API response. Clients receive `code` + `params`
 * and translate locally.
 */
export class DomainError extends Error {
	readonly category: DomainErrorCategory;
	readonly code: ErrorCode;
	readonly params?: DomainErrorParams | undefined;
	readonly details?: unknown;

	constructor(category: DomainErrorCategory, message: string, options?: DomainErrorOptions) {
		super(message, options);
		this.name = "DomainError";
		this.category = category;
		// The option is typed as the SDK catalogue, but untyped callers (plugin JS,
		// worker messages, values read back from storage) can still hand over a raw
		// string at runtime. Refuse it here instead of letting the response
		// middleware silently degrade it to the coarse category: a code no client
		// knows is a contract violation, not a translatable error.
		const code = options?.code;
		if (code !== undefined && !isErrorCode(code)) {
			throw new TypeError(`DomainError code is not in the SDK catalogue: ${String(code)}`);
		}
		this.code = code ?? category;
		this.params = options?.params;
		this.details = options?.details;
	}
}

/** The POSIX error code of a thrown filesystem error ("ENOENT", "EACCES", …), or undefined. */
export function fsErrorCode(error: unknown): string | undefined {
	if (!isRecord(error)) return undefined;
	const code = error.code;

	return typeof code === "string" ? code : undefined;
}

/** Type guard for Node.js `ENOENT` errors — replaces scattered `(error as { code?: string }).code === "ENOENT"` casts. */
export function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
	return fsErrorCode(error) === "ENOENT";
}

/** Extracts a human-readable message from any thrown value (server logs only). */
export function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		const cause = "cause" in error ? error.cause : undefined;
		if (cause instanceof Error && cause.message && !error.message.includes(cause.message)) {
			return `${error.message} (cause: ${cause.message})`;
		}

		return error.message;
	}

	return String(error);
}

/**
 * A stable, catalogued code for an error exposed to an API client: a
 * `DomainError`'s own code, else the fallback. Exception messages and stacks
 * stay in the logs.
 */
export function publicErrorCode(error: unknown, fallback: ErrorCode = "internal"): ErrorCode {
	if (error instanceof DomainError) return error.code;

	return fallback;
}

/**
 * The same for an error string stored earlier (worker rows): a catalogued code
 * is kept, any raw message becomes the fallback. Empty means no error.
 */
export function publicStoredErrorCode(stored: string | null | undefined, fallback: ErrorCode): ErrorCode | undefined {
	if (isNullish(stored) || stored.length === 0) return undefined;

	return isErrorCode(stored) ? stored : fallback;
}

/** Params with undefined values dropped, as the API envelope and the SDK types expect; undefined when none are left. */
export function definedParams(params: DomainErrorParams | undefined): Record<string, string | number | boolean | null> | undefined {
	if (!params) return undefined;

	const defined: Record<string, string | number | boolean | null> = {};
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined) defined[key] = value;
	}

	return Object.keys(defined).length > 0 ? defined : undefined;
}

/** Canonical not-found error carrying the translatable code + params for an entity. */
function notFoundError(entityType: string, entityId?: string): DomainError {
	const message = entityId === undefined ? `${entityType} not found` : `${entityType} not found: ${entityId}`;

	return new DomainError("not_found", message, {
		code: "entity.not_found",
		...(entityId === undefined ? {} : { params: { entityType, entityId } }),
	});
}

type ErrorFactory = Error | ((cause?: unknown) => Error);

function throwNotFound(entityType: string, entityId: string | undefined, customThrow: ErrorFactory | undefined): never {
	if (customThrow) throw typeof customThrow === "function" ? customThrow() : customThrow;

	throw notFoundError(entityType, entityId);
}

/**
 * Not-found guard for records: throws a `not_found` DomainError when the value is null/undefined, or `customThrow`
 * (an instance, or a factory called with no arguments) when one is given. A boolean `isExists()` result of `false`
 * passes, so existence checks must use {@link assertExists} instead.
 */
export function assertFound<T>(
	value: T | null | undefined,
	entityType: string,
	entityId?: string,
	customThrow?: ErrorFactory,
): asserts value is T {
	if (!isNullish(value)) return;

	throwNotFound(entityType, entityId, customThrow);
}

/**
 * Not-found guard for existence probes. `false` from `isExists()` must never
 * reach `assertFound` — this is the boolean twin.
 */
export function assertExists(condition: boolean, entityType: string, entityId?: string, customThrow?: ErrorFactory): asserts condition {
	if (condition) return;

	throwNotFound(entityType, entityId, customThrow);
}

export function assertProfileId(profileId: string | undefined): asserts profileId is string {
	if (!profileId) throw new DomainError("unauthorized", "Active profile required", { code: "auth.profile_required" });
}

export function assertUserId(userId: string | undefined): asserts userId is string {
	if (!userId) throw new DomainError("unauthorized", "Active user required", { code: "auth.user_required" });
}

/** Guards a dependency that must always be present — its absence is a caller bug (500), not a client-facing not-found (404). */
export function assertPresent<T>(value: T | null | undefined, message: string): asserts value is T {
	if (isNullish(value)) throw new DomainError("internal", message);
}

export const ERROR_CODE_PATTERN = /^[a-z][a-z0-9_.]{0,63}$/;

/**
 * The code a failure is recorded and reported with: a domain error keeps its own code, anything else gets
 * the fallback. The exception message itself is never stored or returned.
 */
export function errorCodeOf(error: unknown, fallback: ErrorCode): ErrorCode {
	return error instanceof DomainError ? error.code : fallback;
}

/**
 * A stored error value as a response code. Values written by this release are codes already; older rows
 * hold raw messages, which become the fallback so no exception text reaches a response.
 */
export function toErrorCode(stored: string | null | undefined, fallback: string): string | null {
	if (!stored) return null;

	return ERROR_CODE_PATTERN.test(stored) ? stored : fallback;
}

/** A recorded or dynamic code as a catalogued response code; an uncatalogued value becomes the fallback. */
export function cataloguedErrorCode(value: string | null | undefined, fallback: ErrorCode): ErrorCode | null {
	if (!value) return null;

	return isErrorCode(value) ? value : fallback;
}

/** The catalogued code one bulk item's failure is reported with: a domain error keeps its own code when catalogued, anything else takes the fallback. */
export function bulkErrorCodeOf(error: unknown, fallback: ErrorCode): ErrorCode {
	return cataloguedErrorCode(errorCodeOf(error, fallback), fallback) ?? fallback;
}

/**
 * Converts an unexpected failure into a `DomainError` for logs and job failures.
 * An existing domain error keeps its own code; the fallback code names the
 * operation when a raw error (a driver, a tool, plugin code) is the cause.
 */
export function toDomainError(error: unknown, fallbackMessage: string, fallbackCode?: ErrorCode): DomainError {
	if (error instanceof DomainError) return error;

	const message = error instanceof Error && error.message ? error.message : fallbackMessage;

	return new DomainError("internal", message, { ...(fallbackCode ? { code: fallbackCode } : {}), cause: error });
}

/** Wraps an async function so any thrown error is converted to a `DomainError`. */
export async function withDomainError<T>(label: string, fn: () => Promise<T>, fallbackCode?: ErrorCode): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		throw toDomainError(error, label, fallbackCode);
	}
}
