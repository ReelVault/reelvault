import { describe, expect, test } from "bun:test";

import { validateManifestV2 } from "./manifest-v2.validator";

/**
 * Branches of the v2 manifest validator that the facade-level manifest tests do not
 * reach: shapes rejected before any entry can be inspected, and the optional v2
 * fields read through `validateManifestV2` directly. Every rejection asserts its
 * stable code, never the message text.
 */

/** The validator's error, or the word accepted when it passes. */
function errorOf(fields: Record<string, unknown>): unknown {
	try {
		validateManifestV2(fields);
	} catch (error) {
		return error;
	}

	return "accepted";
}

describe("validateManifestV2", () => {
	test("accepts an empty manifest: every v2 field is optional and keeps its v1 meaning", () => {
		expect(errorOf({})).toBe("accepted");
	});

	test("refuses a permission list that is not an array", () => {
		expect(errorOf({ apiVersion: 2, permissions: {} })).toMatchObject({ category: "validation", code: "plugin.permissions_not_array" });
	});

	test("refuses permissions on a manifest that does not declare apiVersion 2", () => {
		for (const apiVersion of [undefined, 1]) {
			expect(errorOf({ apiVersion, permissions: [{ name: "storage", reason: "keep state" }] })).toMatchObject({
				code: "plugin.api_version_unsupported",
				params: { field: "permissions", required: 2 },
			});
		}
	});

	test("refuses a permission entry that is not an object", () => {
		expect(errorOf({ apiVersion: 2, permissions: ["eventHandler"] })).toMatchObject({ code: "plugin.permission_not_object" });
	});

	test("refuses a permission entry that names no capability", () => {
		expect(errorOf({ apiVersion: 2, permissions: [{ reason: "x" }] })).toMatchObject({ code: "plugin.permission_name_invalid" });
	});

	test("refuses a contributions block that is not an object", () => {
		expect(errorOf({ contributes: [] })).toMatchObject({ code: "plugin.contribution_invalid" });
	});

	test("refuses an operation priority that is not an integer", () => {
		expect(errorOf({ contributes: { operations: [{ id: "a.b", priority: 1.5 }] } })).toMatchObject({
			code: "plugin.contribution_invalid",
		});
	});

	test("refuses an event contribution that is not a non-empty string", () => {
		expect(errorOf({ contributes: { events: [""] } })).toMatchObject({ code: "plugin.contribution_invalid" });
	});

	test("refuses a ui contribution that is not a relative path", () => {
		expect(errorOf({ contributes: { ui: "/absolute/ui.js" } })).toMatchObject({ code: "plugin.contribution_invalid" });
	});

	test("refuses a dependency list that is not an array", () => {
		expect(errorOf({ dependencies: {} })).toMatchObject({ code: "plugin.dependency_invalid" });
	});

	test("refuses a dependency entry that is not an object", () => {
		expect(errorOf({ dependencies: ["org.example"] })).toMatchObject({ code: "plugin.dependency_invalid" });
	});

	test("refuses a dependency without a valid plugin id", () => {
		expect(errorOf({ dependencies: [{ id: "not an id", version: "1.0.0" }] })).toMatchObject({
			code: "plugin.dependency_invalid",
		});
	});

	test("refuses a non-boolean optional flag", () => {
		expect(errorOf({ dependencies: [{ id: "org.example", version: "1.0.0", optional: "yes" }] })).toMatchObject({
			code: "plugin.dependency_invalid",
		});
	});

	test("refuses a conflict list that is not an array", () => {
		expect(errorOf({ conflictsWith: "org.example" })).toMatchObject({ code: "plugin.dependency_invalid" });
	});

	test("refuses a service contract list that is not an array", () => {
		expect(errorOf({ provides: {} })).toMatchObject({ code: "plugin.service_contract_invalid" });
	});

	test("refuses a host list that is not an array", () => {
		expect(errorOf({ hosts: "example.com" })).toMatchObject({ code: "plugin.hosts_not_array" });
	});

	test("refuses a quota block that is not an object", () => {
		expect(errorOf({ quotas: 10 })).toMatchObject({ code: "plugin.quotas_not_object" });
	});
});
