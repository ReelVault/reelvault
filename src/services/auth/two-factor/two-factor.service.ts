import type { ErrorCode } from "@reelvault/sdk/common";

import { countEncryptedBackupCodes } from "@/integrations/better-auth/backup-codes.utils";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { twoFactorRepository } from "@/repositories/auth/two-factor.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { recordSecurityEvent } from "@/services/admin/audit/security-audit.utils";
import { consumePasswordConfirmation } from "@/services/auth/password/password-confirm.limiter";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { normalizeAccountRole } from "@/utils/auth/role.utils";
import { InMemoryRateLimiter } from "@/utils/cache/in-memory.limiter";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { createHash } from "@/utils/crypto/crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { getStampedClientIp, toRateLimitKey } from "@/utils/http/client-ip.utils";
import { rewriteCookieDomain } from "@/utils/http/cookie-domain.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { isTwoFactorRequiredForAccount } from "./two-factor.policy";

const logger = createLogger("TwoFactorService");

/** One TOTP step is 30 seconds and the verifier accepts one step either side; the record outlives that. */
const USED_TOTP_CODE_TTL_MS = 120_000;
const USED_TOTP_CODES_MAX_ENTRIES = 1000;
const usedTotpCodes = new MemoryCache<true>({
	ttlMs: USED_TOTP_CODE_TTL_MS,
	maxSize: USED_TOTP_CODES_MAX_ENTRIES,
	name: "used-totp-codes",
});

const TWO_FACTOR_ACCOUNT_WINDOW_MS = 5 * 60_000;
/** Attempts from every address against one account in the window. Far above the per-address threshold, so one address
 * cannot lock the owner out of the account, yet distributed guessing still runs into a bound. */
const TWO_FACTOR_ACCOUNT_CEILING_ATTEMPTS = 50;
/** Per (account, client address) throttle, mirroring sign-in: the route-level limiter is per-address, which distributed
 * attempts against one account can sidestep. The ceiling is counted per account. */
const TWO_FACTOR_ADDRESS_MAX_ATTEMPTS = 10;
const UNKNOWN_CLIENT_ADDRESS = "unknown";
const TWO_FACTOR_ADDRESS_OVERFLOW_SCOPE = "two-factor-address";
const TWO_FACTOR_ACCOUNT_OVERFLOW_SCOPE = "two-factor-account";
const twoFactorAttemptLimiter = new InMemoryRateLimiter();

/** Replay-cache key for a used code: the digest, so a code does not sit in memory in clear text for its TTL. */
export function totpReplayKey(userId: string, code: string): string {
	return `${userId}:${createHash("sha256").update(code).digest("base64url")}`;
}

/**
 * Thin pass-through to the better-auth two-factor plugin. Success responses are
 * returned raw (the plugin sets cookies while mutating 2FA state); failures are
 * re-thrown as DomainErrors so the client receives the standard error envelope
 * with a stable code instead of better-auth's own body shape.
 */
export const twoFactorService = {
	/** Backup codes the signed-in account can still use (`null` when they cannot be read). The codes themselves are never returned. */
	async countRemainingBackupCodes(headers: Headers): Promise<{ remaining: number | null }> {
		const userId = await betterAuthApi.getSessionUserId(headers);
		if (userId === null) throw new DomainError("unauthorized", "Sign in to see your backup codes", { code: "auth.session_invalid" });

		const encrypted = await twoFactorRepository.findEncryptedBackupCodes(userId);
		if (encrypted === null) return { remaining: 0 };

		return { remaining: await countEncryptedBackupCodes(encrypted) };
	},

	async enable(headers: Headers, password: string): Promise<Response> {
		const userId = await betterAuthApi.getSessionUserId(headers);
		if (userId !== null) consumePasswordConfirmation(userId);
		// awaits: sequential — the change must be stored before the event reads the caller's session.
		const response = await withErrorMapping(betterAuthApi.enableTwoFactor({ password, headers }), "auth.two_factor.invalid_password");
		await publishTwoFactorChanged(headers, true);

		return rewriteCookieDomain(response, headers.get("origin"), headers.get("host"));
	},

	async disable(headers: Headers, password: string): Promise<Response> {
		const userId = await betterAuthApi.getSessionUserId(headers);
		if (userId !== null) {
			const user = await usersRepository.findById(userId);
			// Disabling under enforcement would lock the account out on its next sign-in.
			if (user && isTwoFactorRequiredForAccount({ ...user, role: normalizeAccountRole(user.role) })) {
				throw new DomainError("forbidden", "Two-factor authentication is required for this account", {
					code: "auth.two_factor_required",
				});
			}
			// One account-wide budget with the other password-confirmation routes, before the password is checked.
			consumePasswordConfirmation(userId);
		}
		// awaits: sequential — the change must be stored before the event reads the caller's session.
		const response = await withErrorMapping(betterAuthApi.disableTwoFactor({ password, headers }), "auth.two_factor.invalid_password");
		await publishTwoFactorChanged(headers, false);

		return rewriteCookieDomain(response, headers.get("origin"), headers.get("host"));
	},

	async verifyTotp(headers: Headers, code: string): Promise<Response> {
		const userId = await betterAuthApi.resolvePendingTwoFactorUserId(headers);
		if (userId === null) {
			return await withErrorMapping(betterAuthApi.verifyTotp({ code, headers }), "auth.two_factor.invalid_code");
		}

		const { addressKey, ceilingKey } = consumeTwoFactorAttempt(userId, headers);
		// A TOTP code is valid for about 90 seconds and Better Auth keeps no record of used ones, so a code seen once
		// (shoulder-surfed, or typed into a phishing page) would sign in again. Each code is accepted a single time
		// per account: the same digits are a different code for every other account.
		const replayKey = totpReplayKey(userId, code);
		if (usedTotpCodes.get(replayKey)) {
			recordTwoFactorFailure(userId, headers, "totp", "auth.two_factor.invalid_code");
			throw new DomainError("unauthorized", "Two-factor code was already used", { code: "auth.two_factor.invalid_code" });
		}
		usedTotpCodes.set(replayKey, true);
		try {
			const response = await withErrorMapping(betterAuthApi.verifyTotp({ code, headers }), "auth.two_factor.invalid_code");
			// Typos before a correct code must not eat into the next sign-in's attempts.
			twoFactorAttemptLimiter.reset(addressKey);
			twoFactorAttemptLimiter.reset(ceilingKey);

			return rewriteCookieDomain(response, headers.get("origin"), headers.get("host"));
		} catch (error) {
			// A rejected code never signed anyone in, so it is not burned.
			usedTotpCodes.delete(replayKey);
			recordTwoFactorFailure(userId, headers, "totp", error instanceof DomainError ? error.code : "auth.two_factor.failed");

			throw error;
		}
	},

	async verifyBackupCode(headers: Headers, code: string): Promise<Response> {
		const userId = await betterAuthApi.resolvePendingTwoFactorUserId(headers);
		if (userId === null) {
			return await withErrorMapping(betterAuthApi.verifyBackupCode({ code, headers }), "auth.two_factor.invalid_backup_code");
		}

		// Better Auth spends a backup code on success, so it needs no replay cache; the per-account
		// counter is what bounds guessing these longer-lived secrets from rotating addresses.
		const { addressKey, ceilingKey } = consumeTwoFactorAttempt(userId, headers);
		try {
			const response = await withErrorMapping(betterAuthApi.verifyBackupCode({ code, headers }), "auth.two_factor.invalid_backup_code");
			twoFactorAttemptLimiter.reset(addressKey);
			twoFactorAttemptLimiter.reset(ceilingKey);

			return rewriteCookieDomain(response, headers.get("origin"), headers.get("host"));
		} catch (error) {
			recordTwoFactorFailure(userId, headers, "backupCode", error instanceof DomainError ? error.code : "auth.two_factor.failed");

			throw error;
		}
	},

	async generateBackupCodes(headers: Headers, password: string): Promise<Response> {
		const userId = await betterAuthApi.getSessionUserId(headers);
		if (userId !== null) consumePasswordConfirmation(userId);
		const response = await withErrorMapping(betterAuthApi.generateBackupCodes({ password, headers }), "auth.two_factor.invalid_password");

		return rewriteCookieDomain(response, headers.get("origin"), headers.get("host"));
	},
};

/**
 * Counts one verification attempt against the pending account, per address and across every address.
 * Returns both keys so a success can clear its failures. Throws the same `rate_limit.exceeded` as
 * sign-in when either budget is spent.
 */
function consumeTwoFactorAttempt(userId: string, headers: Headers): { addressKey: string; ceilingKey: string } {
	const addressKey = `two-factor:${userId}:${toRateLimitKey(getStampedClientIp(headers) ?? UNKNOWN_CLIENT_ADDRESS)}`;
	const ceilingKey = `two-factor-account:${userId}`;
	const now = Date.now();
	const addressStatus = twoFactorAttemptLimiter.peek(
		addressKey,
		TWO_FACTOR_ADDRESS_MAX_ATTEMPTS,
		now,
		TWO_FACTOR_ACCOUNT_WINDOW_MS,
		TWO_FACTOR_ADDRESS_OVERFLOW_SCOPE,
	);
	const ceilingStatus = twoFactorAttemptLimiter.peek(
		ceilingKey,
		TWO_FACTOR_ACCOUNT_CEILING_ATTEMPTS,
		now,
		TWO_FACTOR_ACCOUNT_WINDOW_MS,
		TWO_FACTOR_ACCOUNT_OVERFLOW_SCOPE,
	);
	if (addressStatus?.remaining === 0 || ceilingStatus?.remaining === 0) {
		const addressLimited = addressStatus?.remaining === 0;
		const resetMs = addressLimited ? addressStatus.resetMs : (ceilingStatus?.resetMs ?? TWO_FACTOR_ACCOUNT_WINDOW_MS);
		denyTwoFactorAttempt(userId, headers, resetMs, addressLimited ? "address" : "account");
	}
	const addressResult = twoFactorAttemptLimiter.consume(
		addressKey,
		TWO_FACTOR_ADDRESS_MAX_ATTEMPTS,
		TWO_FACTOR_ACCOUNT_WINDOW_MS,
		now,
		TWO_FACTOR_ADDRESS_OVERFLOW_SCOPE,
	);
	const ceilingResult = twoFactorAttemptLimiter.consume(
		ceilingKey,
		TWO_FACTOR_ACCOUNT_CEILING_ATTEMPTS,
		TWO_FACTOR_ACCOUNT_WINDOW_MS,
		now,
		TWO_FACTOR_ACCOUNT_OVERFLOW_SCOPE,
	);
	if (!(addressResult.allowed && ceilingResult.allowed)) {
		const resetMs = addressResult.allowed ? ceilingResult.resetMs : addressResult.resetMs;
		denyTwoFactorAttempt(userId, headers, resetMs, addressResult.allowed ? "account" : "address");
	}

	return { addressKey, ceilingKey };
}

/** Records a failed two-factor verification with the pending account and caller metadata, never the code. */
function recordTwoFactorFailure(userId: string, headers: Headers, method: "totp" | "backupCode", code: string): void {
	recordSecurityEvent(logger, {
		action: "create",
		resourceType: "auth.two_factor",
		resourceId: userId,
		after: { outcome: "failure", code, method },
		context: { actorUserId: userId, headers },
	});
}

function denyTwoFactorAttempt(userId: string, headers: Headers, resetMs: number, limit: "address" | "account"): never {
	const retryAfterSeconds = Math.ceil(resetMs / 1000);
	recordSecurityEvent(logger, {
		action: "create",
		resourceType: "auth.rate_limit",
		resourceId: userId,
		after: { outcome: "denied", code: "rate_limit.exceeded", scope: "two_factor", limit, retryAfterSeconds },
		context: { actorUserId: userId, headers },
	});

	throw new DomainError("too_many_requests", "Too many two-factor attempts for this account.", {
		code: "rate_limit.exceeded",
		params: { retryAfterSeconds },
	});
}

/** Announces a two-factor change once Better Auth stored it; the account is the one the caller's session belongs to. */
async function publishTwoFactorChanged(headers: Headers, enabled: boolean): Promise<void> {
	const userId = await betterAuthApi.getSessionUserId(headers);
	if (userId) pluginEventBus.publish("user.two-factor-changed", { userId, enabled });
}

async function withErrorMapping(pending: Promise<Response>, rejectionCode: ErrorCode): Promise<Response> {
	const response = await pending;
	if (response.ok) return response;

	// Only the status carries over: 4xx from these endpoints means the
	// submitted secret (password / TOTP / backup code) was rejected, so each
	// caller maps to its own stable code. better-auth's message is dropped —
	// responses travel as code + params only.
	if (response.status === 401 || response.status === 403) {
		throw new DomainError("unauthorized", `Two-factor secret rejected (${response.status})`, { code: rejectionCode });
	}

	if (response.status >= 400 && response.status < 500) {
		throw new DomainError("validation", "Two-factor request rejected", { code: rejectionCode });
	}

	throw new DomainError("validation", "Two-factor request failed", { code: "auth.two_factor.failed" });
}
