import { InMemoryRateLimiter } from "@/utils/cache/in-memory.limiter";
import { DomainError } from "@/utils/errors/domain.errors";

/** One window for every route that confirms the account password. */
const PASSWORD_CONFIRM_WINDOW_MS = 15 * 60_000;
/**
 * Confirmations one account may make per window across every sensitive route
 * (password change, two-factor enable/disable, backup codes). Each route keeps
 * its own per-profile bucket; this shared one closes the multiplication those
 * buckets allow by walking routes or switching profiles. A person confirms a
 * few times at most, so the budget never bites legitimate use.
 */
const PASSWORD_CONFIRM_MAX_ATTEMPTS = 10;
const PASSWORD_CONFIRM_OVERFLOW_SCOPE = "password-confirm";
const passwordConfirmLimiter = new InMemoryRateLimiter();

/** Reserves one password confirmation for the account, or throws `rate_limit.exceeded`. */
export function consumePasswordConfirmation(userId: string): void {
	const result = passwordConfirmLimiter.consume(
		`password-confirm:${userId}`,
		PASSWORD_CONFIRM_MAX_ATTEMPTS,
		PASSWORD_CONFIRM_WINDOW_MS,
		Date.now(),
		PASSWORD_CONFIRM_OVERFLOW_SCOPE,
	);
	if (result.allowed) return;

	throw new DomainError("too_many_requests", "Too many password confirmations", {
		code: "rate_limit.exceeded",
		params: { retryAfterSeconds: Math.ceil(result.resetMs / 1000) },
	});
}

/** Test hook: forgets every counted confirmation. */
export function clearPasswordConfirmations(): void {
	passwordConfirmLimiter.clear();
}
