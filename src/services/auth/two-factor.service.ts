import { countEncryptedBackupCodes } from "@/integrations/better-auth/backup-codes.reader";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { twoFactorRepository } from "@/repositories/two-factor.repository";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { DomainError } from "@/utils/domain.errors";
import { MemoryCache } from "@/utils/memory.cache";

/** One TOTP step is 30 seconds and the verifier accepts one step either side; the record outlives that. */
const USED_TOTP_CODE_TTL_MS = 120_000;
const USED_TOTP_CODES_MAX_ENTRIES = 1000;
const usedTotpCodes = new MemoryCache<true>({
	ttlMs: USED_TOTP_CODE_TTL_MS,
	maxSize: USED_TOTP_CODES_MAX_ENTRIES,
	name: "used-totp-codes",
});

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
		// A TOTP code is valid for about 90 seconds and Better Auth keeps no record of used ones, so a code seen once
		// (shoulder-surfed, or typed into a phishing page) would sign in again. Each code is accepted a single time.
		if (usedTotpCodes.get(code)) {
			throw new DomainError("unauthorized", "Two-factor code was already used", { code: "auth.two_factor.invalid_code" });
		}
		usedTotpCodes.set(code, true);
		try {
			return await withErrorMapping(betterAuthApi.verifyTotp({ code, headers }), "auth.two_factor.invalid_code");
		} catch (error) {
			// A rejected code never signed anyone in, so it is not burned.
			usedTotpCodes.delete(code);

			throw error;
		}
	},

	verifyBackupCode(headers: Headers, code: string): Promise<Response> {
		return withErrorMapping(betterAuthApi.verifyBackupCode({ code, headers }), "auth.two_factor.invalid_backup_code");
	},

	generateBackupCodes(headers: Headers, password: string): Promise<Response> {
		return withErrorMapping(betterAuthApi.generateBackupCodes({ password, headers }), "auth.two_factor.invalid_password");
	},
};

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
