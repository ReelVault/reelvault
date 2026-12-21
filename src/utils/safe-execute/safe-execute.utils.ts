import type { Logger } from "@reelvault/sdk";

import { CancellationError } from "@/utils/async/cancellation.utils";
import { DomainError, type DomainErrorCategory } from "@/utils/errors/domain.errors";
import { roundTo } from "@/utils/math/math.utils";

type ErrorFactory = Error | ((cause?: unknown) => Error);

interface SafeExecuteOptions {
	/** Custom error message to use when creating the default InternalError. */
	errorMessage?: string | undefined;
	/** Custom Error instance or factory function `(cause) => Error` to throw when an unhandled error occurs. */
	customThrow?: ErrorFactory | undefined;
	/** Optional additional context/metadata to include in log messages. */
	logContext?: Record<string, unknown> | undefined;
	/**
	 * DomainError codes that are normal flow for the caller (a client asking for
	 * an artifact removed by a regeneration). They still propagate, but log at
	 * debug instead of error, so a failure that is not a 404 can be declared
	 * normal too. A DomainError that answers a 4xx is always logged at debug.
	 */
	expectedErrorCodes?: readonly string[] | undefined;
}

/** The service a `runSafely` call reports for: its name in messages and its logger. */
export interface SafeExecuteContext {
	readonly serviceName: string;
	readonly logger: Logger;
}

function elapsedMs(startTime: number): number {
	return roundTo(performance.now() - startTime, 2);
}

/** Categories that answer a 4xx: the caller sent something refusable, which is not a service failure. */
const CLIENT_ERROR_CATEGORIES: ReadonlySet<DomainErrorCategory> = new Set([
	"validation",
	"unauthorized",
	"forbidden",
	"not_found",
	"conflict",
	"payload_too_large",
	"too_many_requests",
]);

/**
 * A DomainError that is normal flow: a refusal of the caller's request (the
 * request log already records its 4xx) or a code the caller declared expected.
 */
function isExpectedFailure(error: unknown, expectedCodes: readonly string[] | undefined): error is DomainError {
	if (!(error instanceof DomainError)) return false;

	return CLIENT_ERROR_CATEGORIES.has(error.category) || expectedCodes?.includes(error.code) === true;
}

/**
 * Runs `fn` and logs its outcome. Expected `DomainError`s and cancellations pass through;
 * anything else is wrapped as an `internal` DomainError (or `customThrow`).
 * A string third argument is shorthand for `{ errorMessage }`.
 */
export async function runSafely<T>(
	service: SafeExecuteContext,
	operation: string,
	fn: () => Promise<T> | T,
	rawOptions?: string | SafeExecuteOptions,
): Promise<T> {
	const startTime = performance.now();
	const options: SafeExecuteOptions = typeof rawOptions === "string" ? { errorMessage: rawOptions } : (rawOptions ?? {});

	try {
		const result = await fn();
		service.logger.debug("Operation completed", {
			operation,
			durationMs: elapsedMs(startTime),
			...options.logContext,
		});

		return result;
	} catch (error) {
		// Cancellation (superseded scan, session teardown) is expected flow, not
		// a failure — warn and propagate without the error-level noise.
		if (error instanceof CancellationError) {
			service.logger.warn(`Operation ${operation} cancelled`, {
				operation,
				durationMs: elapsedMs(startTime),
				...options.logContext,
			});
			throw error;
		}

		if (isExpectedFailure(error, options.expectedErrorCodes)) {
			service.logger.debug(`Operation ${operation} skipped (expected failure)`, {
				operation,
				durationMs: elapsedMs(startTime),
				code: error.code,
				...options.logContext,
			});
			throw error;
		}

		service.logger.error(`Operation ${operation} failed`, error, {
			operation,
			durationMs: elapsedMs(startTime),
			...options.logContext,
		});

		if (error instanceof DomainError) {
			throw error;
		}

		if (options.customThrow) {
			const errorToThrow = typeof options.customThrow === "function" ? options.customThrow(error) : options.customThrow;
			if (!("cause" in errorToThrow && errorToThrow.cause)) {
				Object.defineProperty(errorToThrow, "cause", {
					value: error,
					configurable: true,
					writable: true,
					enumerable: false,
				});
			}

			throw errorToThrow;
		}

		const message = options.errorMessage
			? `${service.serviceName}.${operation} ${options.errorMessage}`
			: `${service.serviceName}.${operation} failed`;
		throw new DomainError("internal", message, { cause: error });
	}
}
