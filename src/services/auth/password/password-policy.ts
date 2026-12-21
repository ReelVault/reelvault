import { isValidPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@reelvault/sdk/common";

import { DomainError } from "@/utils/errors/domain.errors";

/**
 * Small in-memory deny-list of the most common breached passwords (case-insensitive,
 * NFKC-normalized). It is deliberately curated instead of a large data file; the
 * length rule remains the first gate and this list blocks the worst obvious picks.
 */
export const COMMON_PASSWORDS: ReadonlySet<string> = new Set([
	"password",
	"password1",
	"password12",
	"password123",
	"password1234",
	"passw0rd",
	"p@ssw0rd",
	"12345678",
	"123456789",
	"1234567890",
	"87654321",
	"11111111",
	"00000000",
	"qwerty12",
	"qwerty123",
	"qwertyuiop",
	"1q2w3e4r",
	"q1w2e3r4",
	"zaq12wsx",
	"letmein1",
	"letmein123",
	"welcome1",
	"welcome123",
	"admin123",
	"admin1234",
	"iloveyou",
	"sunshine",
	"princess",
	"football",
	"baseball",
	"monkey123",
	"dragon12",
	"abc12345",
	"abcd1234",
	"trustno1",
	"master123",
	"shadow12",
	"superman",
	"whatever",
	"freedom1",
	"hello123",
	"changeme",
	"changeme123",
	"secret12",
	"login123",
	"test1234",
	"user1234",
	"guest123",
]);

function normalizeForDenyList(password: string): string {
	return password.normalize("NFKC").toLowerCase();
}

export function isCommonPassword(password: string): boolean {
	return COMMON_PASSWORDS.has(normalizeForDenyList(password));
}

/** Refuses a password outside the 8-128 character contract or on the common-password deny-list. */
export function assertPasswordPolicy(password: string): true {
	if (!isValidPassword(password)) {
		throw new DomainError("validation", `Password must be ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters`, {
			code: "auth.weak_password",
		});
	}

	if (isCommonPassword(password)) {
		throw new DomainError("validation", "Password is too common or has been breached", {
			code: "auth.weak_password",
			params: { reason: "common" },
		});
	}

	return true;
}
