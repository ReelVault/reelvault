/**
 * Pure classifiers for an allowed-origin entry. Kept out of the config layer's
 * import path (origin-trust pulls in server config, which imports the settings
 * definitions that validate their entries with these helpers).
 */

const AUTHORITY_END_PATTERN = /[/?#]/;
const WILDCARD_ONLY_HOST_PATTERN = /^[.*]+$/;
const WHITESPACE_PATTERN = /\s/;

/**
 * A wildcard entry whose whole host is wildcards (or dots), e.g. `*`,
 * `http://*` or `*:*`: it names no host label, so treating it as a DNS-label
 * wildcard would either widen trust to every numeric literal or silently do
 * nothing useful. Operators must name a host or host suffix instead.
 */
export function isBareWildcardOrigin(value: string): boolean {
	const trimmed = value.trim();
	if (!trimmed.includes("*")) return false;

	const schemeSeparator = trimmed.indexOf("://");
	const authorityStart = schemeSeparator === -1 ? 0 : schemeSeparator + 3;
	const rest = trimmed.slice(authorityStart);
	const authorityEnd = rest.search(AUTHORITY_END_PATTERN);
	const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
	const host = authority.startsWith("[") ? authority : (authority.split(":")[0] ?? "");

	return host.includes("*") && WILDCARD_ONLY_HOST_PATTERN.test(host);
}

function isValidHttpUrl(value: string): boolean {
	try {
		const url = new URL(value.includes("://") ? value : `http://${value}`);

		return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
	} catch {
		return false;
	}
}

/** True when the matcher can use an allowed-origin entry: a wildcard pattern or
 * an http(s) URL/host. A typo (spaces, stray scheme) would otherwise silently
 * never match — boot warns about every entry this rejects. */
export function isUsableOriginEntry(value: string): boolean {
	const trimmed = value.trim();
	if (trimmed.length === 0) return false;

	if (trimmed.includes("*")) {
		if (WHITESPACE_PATTERN.test(trimmed) || isBareWildcardOrigin(trimmed)) return false;
		if (!trimmed.includes("://")) return true;
		const scheme = trimmed.slice(0, trimmed.indexOf("://")).toLowerCase();

		return scheme === "http" || scheme === "https" || scheme === "*";
	}

	return isValidHttpUrl(trimmed);
}
