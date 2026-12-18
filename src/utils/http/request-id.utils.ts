/** A client request id must be short and log-safe: no whitespace, control characters or separators. */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** The request id when it matches the accepted format, otherwise undefined. */
export function acceptedRequestId(value: string | null | undefined): string | undefined {
	if (value === null || value === undefined) return undefined;

	return REQUEST_ID_PATTERN.test(value) ? value : undefined;
}

/** The accepted client request id, or a fresh server-generated one when missing or invalid. */
export function resolveRequestId(value: string | null | undefined): string {
	return acceptedRequestId(value) ?? crypto.randomUUID();
}
