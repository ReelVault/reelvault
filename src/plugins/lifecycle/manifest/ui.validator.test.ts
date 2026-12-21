import { describe, expect, it } from "bun:test";

import { validatePluginUiManifest } from "./ui.validator";

/** A schema-only dashboard contribution needs no custom-element bundle. */
const SCHEMA = { body: [{ type: "card", children: [{ type: "text", text: "Fixture status" }] }] };

function manifest(surface: Record<string, unknown>) {
	return { name: "Fixture", version: "1.0.0", slots: { "dashboard-section": [{ label: "Status", ...surface }] } };
}

describe("plugin ui slot surfaces", () => {
	it("accepts an inline schema and a schemaRef in a dashboard section", () => {
		expect(validatePluginUiManifest(manifest({ schema: SCHEMA }))).toBeUndefined();
		expect(validatePluginUiManifest(manifest({ schemaRef: "./ui/dashboard.json" }))).toBeUndefined();
	});

	it("rejects a slot contribution that declares two surfaces", () => {
		expect(() => validatePluginUiManifest(manifest({ schema: SCHEMA, action: { type: "navigate", href: "/fixture" } }))).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.ui.slot_entry_ambiguous",
				params: { slot: "dashboard-section" },
			}),
		);
	});

	it("rejects an invalid inline slot schema", () => {
		expect(() => validatePluginUiManifest(manifest({ schema: { body: [{ type: "unknown-node" }] } }))).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.ui.field_unsupported",
				params: { field: "ui.slots.dashboard-section.schema.body" },
			}),
		);
	});

	it("accepts a confined ui.entry relative path", () => {
		for (const entry of ["./index.js", "./assets/app.js", "./dist/ui/index.js", "index.js", "assets/app.js"]) {
			expect(validatePluginUiManifest({ ...manifest({ schema: SCHEMA }), entry })).toBeUndefined();
		}
	});

	it("rejects a ui.entry that escapes through a dot segment", () => {
		for (const entry of ["./../x.js", "../x.js", "./assets/../x.js", "./%2e%2e/x.js", "%2e%2e/x.js", "./assets/%2e%2e%2fx.js", "/x.js"]) {
			expect(() => validatePluginUiManifest({ ...manifest({ schema: SCHEMA }), entry })).toThrow(
				expect.objectContaining({
					category: "validation",
					code: "plugin.ui.field_path_invalid",
					params: { field: "ui.entry" },
				}),
			);
		}
	});

	it("rejects an empty ui.entry", () => {
		expect(() => validatePluginUiManifest({ ...manifest({ schema: SCHEMA }), entry: "" })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.ui.field_not_string",
				params: { field: "ui.entry" },
			}),
		);
	});

	it("rejects a slot schemaRef that is not a relative path", () => {
		expect(() => validatePluginUiManifest(manifest({ schemaRef: "/etc/fixture.json" }))).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.ui.field_path_invalid",
				params: { field: "ui.slots.dashboard-section.schemaRef" },
			}),
		);
	});
});
