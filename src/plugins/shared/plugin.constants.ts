import { PLUGIN_CHECKSUM_PATTERN } from "@reelvault/sdk/plugin";

/** The single format rule for plugin and catalog checksums. */
export function isPluginChecksum(value: unknown): boolean {
	return typeof value === "string" && PLUGIN_CHECKSUM_PATTERN.test(value);
}
