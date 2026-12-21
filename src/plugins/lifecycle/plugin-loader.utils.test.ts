import { expect, test } from "bun:test";

import { toLifecycleError } from "./plugin-loader.utils";

test("gives an exotic lifecycle throw a stable failure code and keeps its cause", () => {
	const cause = { reason: "plugin rejected" };
	const error = toLifecycleError(cause);

	expect(error).toMatchObject({
		name: "DomainError",
		category: "internal",
		code: "plugin.lifecycle_failed",
		cause,
	});
});

test("keeps a thrown Error unchanged so its own code survives the lifecycle boundary", () => {
	const original = new Error("plugin hook failed");

	expect(toLifecycleError(original)).toBe(original);
});
