import { FormatRegistry } from "@sinclair/typebox";

// The SDK schema's email pattern (sdk/common/schema-t.ts), registered on this package's
// TypeBox copy for raw Value.Check calls outside Elysia's validator setup.
const EMAIL_PATTERN =
	/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

/** Registers the SDK's TypeBox formats for raw Value.Check calls outside Elysia's validator setup. */
export function registerTypeboxFormats(): void {
	if (FormatRegistry.Has("email")) return;

	FormatRegistry.Set("email", (value) => EMAIL_PATTERN.test(value));
}
