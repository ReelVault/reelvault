import type { User } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { DAY } from "@/config/server/server.constants";
import { DomainError } from "@/utils/errors/domain.errors";

type PolicyUser = Pick<User, "role" | "twoFactorEnabled"> & { createdAt: Date | string };

/** Whether any account could need TOTP; lets the common path skip a user lookup. */
export function twoFactorEnforcementEnabled(): boolean {
	return serverConfig.auth.twoFactorMode !== "off" || serverConfig.auth.enforceTwoFactor;
}

/** Whether the instance-wide policy requires this account to have a second factor enrolled. */
export function isTwoFactorRequiredForAccount(user: Pick<User, "role">): boolean {
	return (
		serverConfig.auth.twoFactorMode === "all" ||
		(serverConfig.auth.twoFactorMode === "admins" && user.role === "admin") ||
		serverConfig.auth.enforceTwoFactor
	);
}

function isWithinEnrollmentGrace(createdAt: Date | string): boolean {
	const graceDays = serverConfig.auth.twoFactorEnrollmentGraceDays;
	if (graceDays <= 0) return false;

	const ageMs = Date.now() - new Date(createdAt).getTime();

	return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < graceDays * DAY;
}

/**
 * Whether the account may hold a session under the 2FA policy. New accounts get
 * a bounded grace window to enroll; after it, the account needs a configured
 * second factor. Nothing in the request can grant a per-user exemption.
 */
export function isTwoFactorLoginAllowed(user: PolicyUser): boolean {
	if (!isTwoFactorRequiredForAccount(user) || user.twoFactorEnabled) return true;

	return isWithinEnrollmentGrace(user.createdAt);
}

/**
 * The one 2FA decision for every session-issuing and session-resolving path.
 */
export function assertTwoFactorLoginAllowed(user: PolicyUser): void {
	if (isTwoFactorLoginAllowed(user)) return;

	throw new DomainError("forbidden", "Two-factor authentication is required for this account", {
		code: "auth.two_factor_required",
	});
}
