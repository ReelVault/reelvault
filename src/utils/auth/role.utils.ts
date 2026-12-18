import type { AccountRole } from "@reelvault/sdk/common";

/**
 * Canonical account role at the storage/auth boundary. The SDK exposes exactly
 * two roles (`"admin"` and `"user"`): only the literal `"admin"` value grants
 * administrator rights, while every legacy or unknown stored value (including
 * an empty string) is treated as an ordinary `"user"`.
 */
export function normalizeAccountRole(value: unknown): AccountRole {
	return value === "admin" ? "admin" : "user";
}
