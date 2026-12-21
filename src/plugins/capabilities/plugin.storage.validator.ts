import { PLUGIN_STORAGE_KEY_PATTERN } from "@reelvault/sdk/common/plugin-runtime-limits";

import { serverConfig } from "@/config/server/server.config";
import { DomainError } from "@/utils/errors/domain.errors";

export function assertStorageKey(key: string): void {
	if (!PLUGIN_STORAGE_KEY_PATTERN.test(key) || key.length > serverConfig.plugins.storage.maxKeyLength) {
		throw new DomainError(
			"validation",
			`Plugin storage key must match [A-Za-z0-9._-] and be at most ${serverConfig.plugins.storage.maxKeyLength} characters`,
			{ code: "plugin.storage.invalid_key" },
		);
	}
}

/**
 * `JSON.stringify` is typed as returning `string`, but at runtime it returns
 * `undefined` for `undefined`/function/symbol inputs. This wrapper widens the
 * type so the `undefined` guard below is a real check (not an "impossible
 * condition" to the type-aware linter).
 */
function stringifyOrUndefined(value: unknown): string | undefined {
	return JSON.stringify(value);
}

export function serializeStorageValue(value: unknown): string {
	let serialized: string | undefined;
	try {
		serialized = stringifyOrUndefined(value);
	} catch (error) {
		throw new DomainError("validation", "Plugin storage value must be JSON-serializable", {
			cause: error,
			code: "plugin.storage.invalid_value",
		});
	}

	if (serialized === undefined)
		throw new DomainError("validation", "Plugin storage value must be JSON-serializable", { code: "plugin.storage.invalid_value" });

	if (Buffer.byteLength(serialized, "utf8") > serverConfig.plugins.storage.maxValueBytes) {
		throw new DomainError("validation", `Plugin storage value must not exceed ${serverConfig.plugins.storage.maxValueBytes} bytes`, {
			code: "plugin.storage.value_too_large",
		});
	}

	return serialized;
}
