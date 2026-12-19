const MAX_COOKIE_DOMAIN_LENGTH = 253;
const COOKIE_DOMAIN_PATTERN = /^\.?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/i;

/** Whether a value is safe as a `Set-Cookie` Domain attribute: hostname labels with an optional leading dot only. */
export function isValidCookieDomain(value: string): boolean {
	return value.length > 0 && value.length <= MAX_COOKIE_DOMAIN_LENGTH && COOKIE_DOMAIN_PATTERN.test(value);
}

/** One readable line for an unusable `APP_COOKIE_DOMAIN`, or null when it is valid/unset. */
export function cookieDomainIssue(value: string | undefined): string | null {
	if (!value) return null;

	return isValidCookieDomain(value)
		? null
		: 'Expected a cookie domain such as ".rv.lan" (hostname labels only, no scheme, port, whitespace or semicolons).';
}
