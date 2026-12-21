import { EMAIL_PATTERN } from "@reelvault/sdk/common";
import { FormatRegistry } from "@sinclair/typebox";

// The SDK's email pattern, registered on this package's TypeBox copy for raw
// Value.Check calls outside Elysia's validator setup.
/** Registers the SDK's TypeBox formats for raw Value.Check calls outside Elysia's validator setup. */
export function registerTypeboxFormats(): void {
	if (FormatRegistry.Has("email")) return;

	FormatRegistry.Set("email", (value) => EMAIL_PATTERN.test(value));
}
