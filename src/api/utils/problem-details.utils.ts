import type { ApiErrorResponse } from "@reelvault/sdk/common";
import { ERROR_CODE_PATTERN } from "@/utils/domain.errors";

const PROBLEM_TYPE_BASE = "https://reelvault.org/problems";

/** Codes with a documented problem type. Everything else falls back to `about:blank`. */
const KNOWN_CODES: ReadonlySet<string> = new Set([
	"validation",
	"unauthorized",
	"forbidden",
	"not_found",
	"conflict",
	"timeout",
	"too_many_requests",
	"internal",
	"validation.invalid_request",
	"entity.not_found",
	"rate_limit.exceeded",
]);
const KNOWN_PREFIXES = ["validation.", "auth.", "entity.", "rate_limit."] as const;
const KNOWN_SUFFIXES: ReadonlySet<string> = new Set([
	"not_found",
	"conflict",
	"timeout",
	"exceeded",
	"invalid_request",
	"invalid",
	"required",
	"denied",
]);

const STATUS_TITLES: Record<number, string> = {
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	408: "Request Timeout",
	409: "Conflict",
	429: "Too Many Requests",
	500: "Internal Server Error",
};
const STATUS_DETAILS: Record<number, string> = {
	400: "The request could not be validated.",
	401: "Authentication is required.",
	403: "You do not have permission to perform this request.",
	404: "The requested resource was not found.",
	408: "The request could not be completed in time.",
	409: "The request conflicts with the current state of the resource.",
	429: "Too many requests were sent. Try again later.",
	500: "An unexpected error occurred.",
};

/** A JSON pointer into the body, or the name of a query/header/path parameter. */
export interface ProblemErrorEntry {
	pointer?: string | undefined;
	parameter?: string | undefined;
}

/** The legacy envelope plus RFC 9457 members. The SDK type stays unchanged for compatibility. */
export type ApiProblemResponse = ApiErrorResponse & {
	type: string;
	title: string;
	status: number;
	detail: string;
	instance: string;
	errors?: ProblemErrorEntry[] | undefined;
};

export interface ProblemDetails {
	type: string;
	title: string;
	status: number;
	detail: string;
	instance: string;
	errors?: ProblemErrorEntry[] | undefined;
}

/** Stable URI reference for a code; unrecognised or malformed codes get the RFC default. */
export function problemTypeFor(code: string): string {
	if (!ERROR_CODE_PATTERN.test(code)) return "about:blank";
	if (KNOWN_CODES.has(code)) return `${PROBLEM_TYPE_BASE}/${code}`;
	if (KNOWN_PREFIXES.some((prefix) => code.startsWith(prefix))) return `${PROBLEM_TYPE_BASE}/${code}`;

	const suffix = code.slice(code.lastIndexOf(".") + 1);
	if (KNOWN_SUFFIXES.has(suffix)) return `${PROBLEM_TYPE_BASE}/${code}`;

	return "about:blank";
}

/** Never derives `detail` from the thrown message: it is a log-only diagnostic. */
export function problemDetails(status: number, code: string, instance: string, errors?: ProblemErrorEntry[]): ProblemDetails {
	const details: ProblemDetails = {
		type: problemTypeFor(code),
		title: STATUS_TITLES[status] ?? "Error",
		status,
		detail: STATUS_DETAILS[status] ?? "An error occurred.",
		instance,
	};
	if (errors) details.errors = errors;

	return details;
}
