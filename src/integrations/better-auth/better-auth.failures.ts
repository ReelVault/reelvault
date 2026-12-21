import type { ErrorCode } from "@reelvault/sdk/common";
import { isAPIError } from "better-auth/api";

import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

/** better-auth error `code`s mapped onto the API's stable error codes. */
const CONFLICT_CODES = new Set(["USER_ALREADY_EXISTS", "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL"]);
const WEAK_PASSWORD_CODES = new Set(["PASSWORD_TOO_SHORT", "PASSWORD_TOO_LONG"]);

const DEFAULT_INVALID_PASSWORD_CODE: ErrorCode = "auth.invalid_credentials";

/**
 * Translates a better-auth failure (HTTP status + its machine `code`) into a DomainError.
 * better-auth's `message` is English prose; the API only ever carries stable codes, so the
 * prose is never forwarded.
 *
 * `invalidPasswordCode` names the code for a rejected password: wrong login credentials by
 * default, or a flow-specific code (e.g. a wrong *current* password, which is a 400 so
 * that clients do not mistake it for an expired session).
 */
function mapFailure(status: number, code: string, invalidPasswordCode: ErrorCode, cause?: unknown): DomainError {
	if (CONFLICT_CODES.has(code)) return new DomainError("conflict", "Email is already registered", { code: "auth.email_registered", cause });

	if (WEAK_PASSWORD_CODES.has(code))
		return new DomainError("validation", "Password length is not allowed", { code: "auth.weak_password", cause });

	if (code === "INVALID_EMAIL") return new DomainError("validation", "Email is not valid", { code: "auth.invalid_email", cause });

	if (code === "BANNED_USER") return new DomainError("forbidden", "This account is blocked", { code: "auth.user_banned", cause });

	if (code === "INVALID_PASSWORD" || code === "INVALID_EMAIL_OR_PASSWORD") {
		return invalidPasswordCode === DEFAULT_INVALID_PASSWORD_CODE
			? new DomainError("unauthorized", "Invalid email or password", { code: invalidPasswordCode, cause })
			: new DomainError("validation", "Current password is incorrect", { code: invalidPasswordCode, cause });
	}

	if (status === 401) return new DomainError("unauthorized", "Authentication failed", { code: DEFAULT_INVALID_PASSWORD_CODE, cause });

	if (status === 403) return new DomainError("forbidden", "Not allowed", { code: "auth.not_allowed", cause });

	if (status === 404) return new DomainError("not_found", "Not found", { code: "auth.not_found", cause });

	if (status >= 400 && status < 500)
		return new DomainError("validation", "Authentication request rejected", { code: "auth.request_rejected", cause });

	return new DomainError("internal", "Authentication provider failed", { code: "auth.provider_failed", cause });
}

/** The better-auth machine `code` carried by an error body, or "" when the body has none. */
function codeOf(body: unknown): string {
	return isRecord(body) && typeof body.code === "string" ? body.code : "";
}

/** Maps a non-OK better-auth `Response` (`{ code, message }` body) to a DomainError. */
export async function toAuthFailure(
	response: Response,
	invalidPasswordCode: ErrorCode = DEFAULT_INVALID_PASSWORD_CODE,
): Promise<DomainError> {
	const body: unknown = await response
		.clone()
		.json()
		.catch(() => null);

	return mapFailure(response.status, codeOf(body), invalidPasswordCode);
}

/** Runs a better-auth server call and rethrows its `APIError` as a DomainError (other errors pass through). */
export async function withAuthFailures<T>(
	operation: () => Promise<T>,
	invalidPasswordCode: ErrorCode = DEFAULT_INVALID_PASSWORD_CODE,
): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (!isAPIError(error)) throw error;

		throw mapFailure(error.statusCode, codeOf(error.body), invalidPasswordCode, error);
	}
}
