import { type ApiProblemError, isErrorCode } from "@reelvault/sdk/common";

import { ERROR_CODE_PATTERN } from "@/utils/errors/domain.errors";

const PROBLEM_TYPE_BASE = "https://reelvault.org/problems";

const STATUS_TITLES: Record<number, string> = {
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	408: "Request Timeout",
	409: "Conflict",
	413: "Content Too Large",
	421: "Misdirected Request",
	429: "Too Many Requests",
	499: "Client Closed Request",
	500: "Internal Server Error",
};
const STATUS_DETAILS: Record<number, string> = {
	400: "The request could not be validated.",
	401: "Authentication is required.",
	403: "You do not have permission to perform this request.",
	404: "The requested resource was not found.",
	408: "The request could not be completed in time.",
	409: "The request conflicts with the current state of the resource.",
	413: "The request body is larger than the server accepts.",
	421: "This server does not answer for the requested host name.",
	429: "Too many requests were sent. Try again later.",
	499: "The client closed the connection before the response was sent.",
	500: "An unexpected error occurred.",
};

export interface ProblemDetails {
	type: string;
	title: string;
	status: number;
	detail: string;
	instance: string;
	errors?: ApiProblemError[];
}

/** Stable URI reference for every catalogued code; uncatalogued or malformed codes get the RFC default. */
export function problemTypeFor(code: string): string {
	if (!(ERROR_CODE_PATTERN.test(code) && isErrorCode(code))) return "about:blank";

	return `${PROBLEM_TYPE_BASE}/${code}`;
}

/** Never derives `detail` from the thrown message: it is a log-only diagnostic. */
export function problemDetails(status: number, code: string, instance: string, errors?: ApiProblemError[]): ProblemDetails {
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
