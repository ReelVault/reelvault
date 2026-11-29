/** Valid plugin identifier: alphanumeric, dots, hyphens, underscores. Must start with alphanumeric. */
export const PLUGIN_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const CHECKSUM_PATTERN = /^sha256-[a-f0-9]{64}$/;

/** The single format rule for plugin and catalog checksums. */
export function isPluginChecksum(value: unknown): boolean {
	return typeof value === "string" && CHECKSUM_PATTERN.test(value);
}
