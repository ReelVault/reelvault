import { countEncryptedBackupCodes } from "@/integrations/better-auth/backup-codes.reader";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { twoFactorRepository } from "@/repositories/auth/two-factor.repository";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { InMemoryRateLimiter } from "@/utils/cache/in-memory.limiter";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError } from "@/utils/errors/domain.errors";
import { getStampedClientIp, toRateLimitKey } from "@/utils/http/client-ip.utils";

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
const twoFactorAttemptLimiter = new InMemoryRateLimiter();

/**
 * Thin pass-through to the better-auth two-factor plugin. Success responses are
 * returned raw (the plugin sets cookies while mutating 2FA state); failures are
 * re-thrown as DomainErrors so the client receives the standard error envelope
 * with a stable code instead of better-auth's own body shape.
 */
export const twoFactorService = {
	/** Backup codes the signed-in account can still use (`null` when they cannot be read). The codes themselves are never returned. */
	async countRemainingBackupCodes(headers: Headers): Promise<{ remaining: number | null }> {
		const session = await betterAuthApi.getSession({ headers, query: { disableCookieCache: true } });
		if (!session) throw new DomainError("unauthorized", "Sign in to see your backup codes", { code: "auth.session_invalid" });

		const encrypted = await twoFactorRepository.findEncryptedBackupCodes(session.user.id);
		if (encrypted === null) return { remaining: 0 };

		return { remaining: await countEncryptedBackupCodes(encrypted) };
	},

	async enable(headers: Headers, password: string): Promise<Response> {
		// awaits: sequential — the change must be stored before the event reads the caller's session.
		const response = await withErrorMapping(betterAuthApi.enableTwoFactor({ password, headers }), "auth.two_factor.invalid_password");
		await publishTwoFactorChanged(headers, true);

		return response;
	},

	async disable(headers: Headers, password: string): Promise<Response> {
		// awaits: sequential — the change must be stored before the event reads the caller's session.
		const response = await withErrorMapping(betterAuthApi.disableTwoFactor({ password, headers }), "auth.two_factor.invalid_password");
		await publishTwoFactorChanged(headers, false);

		return response;
	},

	async verifyTotp(headers: Headers, code: string): Promise<Response> {
		const userId = await betterAuthApi.resolvePendingTwoFactorUserId(headers);
		if (userId === null) {
			return await withErrorMapping(betterAuthApi.verifyTotp({ code, headers }), "auth.two_factor.invalid_code");
		}

		const addressKey = consumeTwoFactorAttempt(userId, headers);
		// A TOTP code is valid for about 90 seconds and Better Auth keeps no record of used ones, so a code seen once
		// (shoulder-surfed, or typed into a phishing page) would sign in again. Each code is accepted a single time
		// per account: the same digits are a different code for every other account.
		const replayKey = `${userId}:${code}`;
		if (usedTotpCodes.get(replayKey)) {
			throw new DomainError("unauthorized", "Two-factor code was already used", { code: "auth.two_factor.invalid_code" });
		}
		usedTotpCodes.set(replayKey, true);
		try {
			const response = await withErrorMapping(betterAuthApi.verifyTotp({ code, headers }), "auth.two_factor.invalid_code");
			// Typos before a correct code must not eat into the next sign-in's attempts.
			twoFactorAttemptLimiter.reset(addressKey);

			return response;
		} catch (error) {
			// A rejected code never signed anyone in, so it is not burned.
			usedTotpCodes.delete(replayKey);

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
		const addressKey = consumeTwoFactorAttempt(userId, headers);
		const response = await withErrorMapping(betterAuthApi.verifyBackupCode({ code, headers }), "auth.two_factor.invalid_backup_code");
		twoFactorAttemptLimiter.reset(addressKey);

		return response;
	},

	generateBackupCodes(headers: Headers, password: string): Promise<Response> {
		return withErrorMapping(betterAuthApi.generateBackupCodes({ password, headers }), "auth.two_factor.invalid_password");
	},
};

/**
 * Counts one verification attempt against the pending account, per address and across every address.
 * Returns the per-address key so a success can clear just that address's failures. Throws the same
 * `rate_limit.exceeded` as sign-in when either budget is spent.
 */
function consumeTwoFactorAttempt(userId: string, headers: Headers): string {
	const addressKey = `two-factor:${userId}:${toRateLimitKey(getStampedClientIp(headers) ?? UNKNOWN_CLIENT_ADDRESS)}`;
	const ceilingKey = `two-factor-account:${userId}`;
	const addressResult = twoFactorAttemptLimiter.consume(addressKey, TWO_FACTOR_ADDRESS_MAX_ATTEMPTS, TWO_FACTOR_ACCOUNT_WINDOW_MS);
	const ceilingResult = twoFactorAttemptLimiter.consume(ceilingKey, TWO_FACTOR_ACCOUNT_CEILING_ATTEMPTS, TWO_FACTOR_ACCOUNT_WINDOW_MS);
	if (!(addressResult.allowed && ceilingResult.allowed)) {
		const resetMs = addressResult.allowed ? ceilingResult.resetMs : addressResult.resetMs;
		throw new DomainError("too_many_requests", "Too many two-factor attempts for this account.", {
			code: "rate_limit.exceeded",
			params: { retryAfterSeconds: Math.ceil(resetMs / 1000) },
		});
	}

	return addressKey;
}

/** Announces a two-factor change once Better Auth stored it; the account is the one the caller's session belongs to. */
async function publishTwoFactorChanged(headers: Headers, enabled: boolean): Promise<void> {
	const session = await betterAuthApi.getSession({ headers, query: { disableCookieCache: true } });
	if (session) pluginEventBus.publish("user.two-factor-changed", { userId: session.user.id, enabled });
}

async function withErrorMapping(pending: Promise<Response>, rejectionCode: string): Promise<Response> {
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
