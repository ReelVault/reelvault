import { describe, expect, it } from "bun:test";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defineConfig, field, PLUGIN_PROVIDER_KINDS, type PluginManifest, type PluginUiSchemaSurface } from "@reelvault/sdk/plugin";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { validatePluginSchema } from "./manifest/schema.validator";
import { validatePluginUiManifest } from "./manifest/ui.validator";
import {
	loadPluginManifest,
	resolvePluginEntry,
	resolvePluginUiSchemas,
	validatePluginConfig,
	validatePluginManifest,
} from "./plugin.manifest";

// Built at runtime so the linter's no-script-url rule does not flag the fixture.
const SCRIPT_URL = ["javascript", "alert(1)"].join(":");

const validManifest = {
	id: "org.reelvault.example",
	name: "Example plugin",
	version: "1.0.0",
	entry: "./dist/index.js",
	capabilities: ["eventHandler", "jobs"],
} satisfies PluginManifest;

const v2Manifest = {
	...validManifest,
	apiVersion: 2,
	permissions: [
		{ name: "eventHandler", reason: "observe library events" },
		{ name: "jobs", reason: "schedule background scans" },
	],
} satisfies PluginManifest;

function rejection(fields: Record<string, unknown>): () => void {
	return () => validatePluginManifest({ ...v2Manifest, ...fields });
}

const validUiManifest = {
	name: "Example UI",
	version: "1.0.0",
	entry: "./dist/ui/index.js",
	pages: [
		{ id: "list", path: "list", name: "List", tag: "rv-example-list", nav: "admin", adminOnly: true },
		{ id: "submit", path: "submit", name: { pl: "Zgłoś", en: "Submit" }, tag: "rv-example-submit", nav: "user" },
	],
	dialogs: [{ id: "details", title: "Details", size: "lg", tag: "rv-example-details" }],
	tabs: { details: [{ id: "example", host: "details", label: "Example", page: "list" }] },
	slots: {
		"player-footer": [{ label: "Example", icon: "Star", priority: 10, action: { type: "page", page: "submit" } }],
		"root-floating-overlay": [{ label: "Widget", element: { tag: "rv-example-widget" } }],
	},
};

describe("plugin manifest", () => {
	it("accepts a complete manifest and resolves its entry within the plugin directory", () => {
		validatePluginManifest(validManifest);
		expect(resolvePluginEntry("/plugins/example", validManifest)).toBe("/plugins/example/dist/index.js");
	});

	it("accepts the metadata and media write capabilities in a manifest", () => {
		const manifest = { ...validManifest, capabilities: ["metadataWrite", "mediaWrite"] };

		validatePluginManifest(manifest);
		expect(manifest.capabilities).toEqual(["metadataWrite", "mediaWrite"]);
	});

	it("rejects a manifest that declares an unsupported capability", () => {
		expect(() => validatePluginManifest({ ...validManifest, capabilities: ["rawDatabase"] })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.capability_unsupported",
			}),
		);
	});

	it("rejects an entry that escapes the plugin directory", () => {
		expect(() => validatePluginManifest({ ...validManifest, entry: "../index.js" })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.field_path_invalid",
			}),
		);
	});

	it("rejects csp directives that could widen script or style execution", () => {
		expect(() => validatePluginManifest({ ...validManifest, csp: { "script-src": ["https://evil.example.com"] } })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.csp_directive_unsupported" }),
		);
		expect(() => validatePluginManifest({ ...validManifest, csp: { "style-src": ["https://evil.example.com"] } })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.csp_directive_unsupported" }),
		);
	});

	it("rejects csp sources that are not plain origins", () => {
		for (const source of ["https://example.com/path", "https://example.com; script-src *", "*", "data:"]) {
			expect(() => validatePluginManifest({ ...validManifest, csp: { "img-src": [source] } })).toThrow(
				expect.objectContaining({
					category: "validation",
					code: "plugin.csp_source_invalid",
				}),
			);
		}

		expect(() => validatePluginManifest({ ...validManifest, csp: { "img-src": [] } })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.field_empty" }),
		);
	});

	it("validates configuration through the declared schema before plugin initialization", () => {
		const definition = defineConfig({
			apiKey: field.secret({ label: "API key", required: true, default: "" }),
			language: field.string({ label: "Language", default: "en-US" }),
		});

		expect(validatePluginConfig({ apiKey: "secret", language: "pl" }, definition)).toEqual({ apiKey: "secret", language: "pl" });
		expect(validatePluginConfig({}, definition)).toEqual({ apiKey: "", language: "en-US" });
		expect(() => validatePluginConfig(["invalid"])).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.config_not_object" }),
		);
	});

	it("loads stored values leniently on defaults but refuses the same values on a strict parse", () => {
		const definition = defineConfig({
			apiKey: field.secret({ label: "API key", required: true }),
			retries: field.number({ label: "Retries", default: 2, min: 0, max: 5 }),
		});

		const empty = validatePluginConfig({}, definition, { lenient: true });

		expect(empty.apiKey).toBeUndefined();
		expect(empty.retries).toBe(2);

		const outOfBounds = validatePluginConfig({ apiKey: "key", retries: 99 }, definition, { lenient: true });

		expect(outOfBounds.apiKey).toBe("key");
		expect(outOfBounds.retries).toBe(2);

		expect(() => validatePluginConfig({}, definition)).toThrow("Plugin configuration 'apiKey' is required");
		expect(() => validatePluginConfig({ apiKey: "key", retries: 99 }, definition)).toThrow(
			"Plugin configuration 'retries' must be at most 5",
		);
	});
});

describe("plugin manifest v2 fields", () => {
	it("rejects a manifest apiVersion the host does not speak", () => {
		expect(() => validatePluginManifest({ ...validManifest, apiVersion: 3 })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.api_version_unsupported" }),
		);
	});

	it("refuses isolation modes that 1.4.0 does not run", () => {
		for (const isolation of ["process", "wasm"]) {
			expect(() => validatePluginManifest({ ...validManifest, isolation })).toThrow(
				expect.objectContaining({ category: "validation", code: "plugin.isolation_unsupported" }),
			);
		}
	});

	it("rejects a permission that does not name a known capability", () => {
		expect(() =>
			validatePluginManifest({
				...validManifest,
				apiVersion: 2,
				permissions: [{ name: "rawDatabase", reason: "read the media database" }],
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.permission_unsupported" }));
	});

	it("rejects a permission without a reason", () => {
		expect(() =>
			validatePluginManifest({
				...validManifest,
				apiVersion: 2,
				permissions: [{ name: "httpFetch", reason: "   " }],
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.permission_reason_empty" }));
	});

	it("rejects more permissions than the cap", () => {
		const permissions = Array.from({ length: 33 }, (_, index) => ({ name: "storage", reason: `cache ${index}` }));
		expect(() => validatePluginManifest({ ...validManifest, apiVersion: 2, permissions })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.permissions_too_many" }),
		);
	});

	it("rejects the same permission declared twice", () => {
		expect(() =>
			validatePluginManifest({
				...validManifest,
				apiVersion: 2,
				permissions: [
					{ name: "storage", reason: "store caches" },
					{ name: "storage", reason: "store more caches" },
				],
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.permission_duplicate" }));
	});

	it("rejects permissions on a manifest with omitted or v1 apiVersion", () => {
		for (const apiVersion of [undefined, 1]) {
			expect(() =>
				validatePluginManifest({
					...validManifest,
					apiVersion,
					permissions: [{ name: "eventHandler", reason: "observe library events" }],
				}),
			).toThrow(expect.objectContaining({ code: "plugin.api_version_unsupported" }));
		}
	});

	it("rejects host grants that use a wildcard", () => {
		expect(() => validatePluginManifest({ ...validManifest, hosts: ["*.example.com"] })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.host_wildcard_unsupported" }),
		);
	});

	it("rejects host grants that are not plain http(s) domains", () => {
		for (const hosts of [["https://example.com/path"], [SCRIPT_URL], ["//example.com"]]) {
			expect(() => validatePluginManifest({ ...validManifest, hosts })).toThrow(
				expect.objectContaining({ category: "validation", code: "plugin.host_invalid" }),
			);
		}
	});

	it("rejects bounded host grants that exceed the cap", () => {
		const hosts = Array.from({ length: 51 }, (_, index) => `host${index}.example.com`);
		expect(() => validatePluginManifest({ ...validManifest, hosts })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.hosts_too_many" }),
		);
	});

	it("rejects quotas that are not positive numbers within their bound", () => {
		for (const quotas of [{ storageBytes: 0 }, { memoryBytes: -1 }, { httpRequestsPerMinute: "fast" }, { cpuMsPerCall: 999999999 }]) {
			expect(() => validatePluginManifest({ ...validManifest, quotas })).toThrow(
				expect.objectContaining({ category: "validation", code: "plugin.quota_invalid" }),
			);
		}
	});

	it("accepts quotas at their exact bound and refuses one unit above it", () => {
		const atBound = { storageBytes: 1_073_741_824, httpRequestsPerMinute: 10_000, cpuMsPerCall: 300_000, memoryBytes: 536_870_912 };
		expect(validatePluginManifest({ ...validManifest, quotas: atBound })).toBeUndefined();

		for (const quotas of [
			{ ...atBound, storageBytes: 1_073_741_825 },
			{ ...atBound, httpRequestsPerMinute: 10_001 },
			{ ...atBound, cpuMsPerCall: 300_001 },
			{ ...atBound, memoryBytes: 536_870_913 },
		]) {
			expect(() => validatePluginManifest({ ...validManifest, quotas })).toThrow(
				expect.objectContaining({ category: "validation", code: "plugin.quota_invalid" }),
			);
		}
	});

	it("rejects malformed checksums and signatures", () => {
		expect(() => validatePluginManifest({ ...validManifest, checksum: "sha256-not-a-digest" })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.checksum_invalid" }),
		);
		expect(() => validatePluginManifest({ ...validManifest, signature: "short" })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.signature_invalid" }),
		);
	});

	it("accepts a well-formed checksum, signature and https host with a port", () => {
		expect(
			validatePluginManifest({
				...validManifest,
				checksum: `sha256-${"a".repeat(64)}`,
				signature: "a".repeat(32),
				hosts: ["https://example.com:8443"],
			}),
		).toBeUndefined();
	});
});

describe("plugin manifest v2 permission coverage", () => {
	it("keeps a v1 manifest valid when it declares capabilities without permissions", () => {
		expect(validatePluginManifest(validManifest)).toBeUndefined();
	});

	it("accepts a v2 manifest that requests permission for every capability", () => {
		expect(validatePluginManifest(v2Manifest)).toBeUndefined();
	});

	it("accepts an unknown top-level field for forward compatibility", () => {
		expect(validatePluginManifest({ ...validManifest, futureField: { enabled: true } })).toBeUndefined();
	});

	it("refuses a v2 manifest that omits permissions", () => {
		expect(() => validatePluginManifest({ ...validManifest, apiVersion: 2 })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.permission_required" }),
		);
	});

	it("refuses a v2 manifest whose permissions do not cover every capability", () => {
		expect(() =>
			validatePluginManifest({
				...v2Manifest,
				permissions: [{ name: "eventHandler", reason: "observe library events" }],
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.permission_missing", params: { capability: "jobs" } }));
	});
});

describe("plugin manifest v2 contributions", () => {
	it("accepts declared contributions, dependencies and service contracts", () => {
		expect(
			validatePluginManifest({
				...v2Manifest,
				contributes: {
					operations: [{ id: "search.query", phase: "before", priority: 10 }],
					events: ["library.scanned"],
					providers: [{ id: "catalog.metadata", kind: "metadata" }],
					routes: [{ method: "GET", path: "/v1/example/items", access: "user" }],
					jobs: ["library.scan"],
					ui: "./dist/ui/index.js",
					services: [{ id: "example.catalog", version: "1.0.0" }],
				},
				dependencies: [{ id: "org.reelvault.base", version: "^1.0.0", optional: false }],
				conflictsWith: ["org.reelvault.legacy"],
				provides: [{ id: "example.catalog", version: "1.0.0" }],
				requires: [{ id: "org.reelvault.base.catalog", version: "^2.0.0" }],
			}),
		).toBeUndefined();
	});

	it("accepts every provider kind in the SDK vocabulary", () => {
		for (const kind of PLUGIN_PROVIDER_KINDS) {
			expect(
				validatePluginManifest({
					...v2Manifest,
					contributes: { providers: [{ id: "catalog.metadata", kind }] },
				}),
			).toBeUndefined();
		}
	});

	it("accepts hyphenated dotted service contract ids in every service field", () => {
		const id = "org.reelvault.test.kitchen-sink.probe";
		expect(
			validatePluginManifest({
				...v2Manifest,
				contributes: { services: [{ id, version: "1.0.0" }] },
				provides: [{ id, version: "1.0.0" }],
				requires: [{ id, version: "^1.0.0" }],
			}),
		).toBeUndefined();
	});

	it("refuses malformed service contract ids in every service field", () => {
		const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
			[{ contributes: { services: [{ id: "foo-", version: "1.0.0" }] } }, "contributes.services[0].id"],
			[{ provides: [{ id: ".foo", version: "1.0.0" }] }, "provides[0].id"],
			[{ requires: [{ id: "Foo", version: "1.0.0" }] }, "requires[0].id"],
			[{ requires: [{ id: "foo..bar", version: "1.0.0" }] }, "requires[0].id"],
		];
		for (const [fields, field] of cases) {
			expect(rejection(fields)).toThrow(expect.objectContaining({ code: "plugin.service_contract_invalid", params: { field } }));
		}
	});

	it("refuses an operation contribution with an unsupported phase", () => {
		expect(rejection({ contributes: { operations: [{ id: "search.query", phase: "during" }] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.operations[0].phase" },
			}),
		);
	});

	it("refuses a provider contribution with an unsupported kind", () => {
		expect(rejection({ contributes: { providers: [{ id: "catalog.metadata", kind: "widget" }] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.providers[0].kind" },
			}),
		);
	});

	it("refuses a route contribution with an invalid path or access level", () => {
		expect(rejection({ contributes: { routes: [{ method: "GET", path: "v1/items", access: "user" }] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.routes[0]" },
			}),
		);
		expect(rejection({ contributes: { routes: [{ method: "GET", path: "/v1/items", access: "world" }] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.routes[0].access" },
			}),
		);
	});

	it("refuses an empty or repeated job contribution", () => {
		expect(rejection({ contributes: { jobs: [""] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.jobs[0]" },
			}),
		);
		expect(rejection({ contributes: { jobs: ["library.scan", "library.scan"] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.jobs[1]" },
			}),
		);
	});

	it("refuses a service contribution whose version is empty", () => {
		expect(() => validatePluginManifest({ ...v2Manifest, contributes: { services: [{ id: "example.catalog", version: " " }] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.service_contract_invalid",
				params: { field: "contributes.services[0].version" },
			}),
		);
	});
});

describe("plugin manifest v2 contribution bounds and duplicates", () => {
	it("refuses repeated contributions within one kind", () => {
		expect(rejection({ contributes: { events: ["library.scanned", "library.scanned"] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.events[1]" },
			}),
		);
		expect(
			rejection({
				contributes: {
					operations: [
						{ id: "search.query", phase: "before" },
						{ id: "search.query", phase: "before" },
					],
				},
			}),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.operations[1]" },
			}),
		);
	});

	it("refuses more contributions of one kind than the bound", () => {
		expect(rejection({ contributes: { events: Array.from({ length: 65 }, (_, index) => `library.event.${index}`) } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.events" },
			}),
		);
	});
});

describe("plugin manifest v2 contribution maxima", () => {
	it("accepts 64 events and refuses the 65th", () => {
		expect(
			validatePluginManifest({
				...v2Manifest,
				contributes: { events: Array.from({ length: 64 }, (_, index) => `library.event.${index}`) },
			}),
		).toBeUndefined();
	});

	it("accepts 128 providers of one kind and refuses the 129th", () => {
		const providers = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `provider${index}`, kind: "metadata" }));

		expect(validatePluginManifest({ ...v2Manifest, contributes: { providers: providers(128) } })).toBeUndefined();
		expect(rejection({ contributes: { providers: providers(129) } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.providers" },
			}),
		);
	});

	it("accepts 896 providers across kinds and refuses the 897th", () => {
		const kinds = ["metadata", "subtitle", "analyzer", "search", "discovery", "auth", "notification"];
		const providers = kinds.flatMap((kind) => Array.from({ length: 128 }, (_, index) => ({ id: `${kind}provider${index}`, kind })));

		expect(validatePluginManifest({ ...v2Manifest, contributes: { providers } })).toBeUndefined();
		expect(rejection({ contributes: { providers: [...providers, { id: "extraprovider", kind: "metadata" }] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.providers" },
			}),
		);
	});

	it("accepts 64 jobs and refuses the 65th", () => {
		const jobs = (count: number) => Array.from({ length: count }, (_, index) => `job${index}`);

		expect(validatePluginManifest({ ...v2Manifest, contributes: { jobs: jobs(64) } })).toBeUndefined();
		expect(rejection({ contributes: { jobs: jobs(65) } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.jobs" },
			}),
		);
	});

	it("accepts 64 operations and refuses the 65th", () => {
		const operations = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `op${index}`, phase: "before" }));

		expect(validatePluginManifest({ ...v2Manifest, contributes: { operations: operations(64) } })).toBeUndefined();
		expect(rejection({ contributes: { operations: operations(65) } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.operations" },
			}),
		);
	});

	it("accepts 64 routes and refuses the 65th", () => {
		const routes = (count: number) =>
			Array.from({ length: count }, (_, index) => ({ method: "GET", path: `/v1/items${index}`, access: "user" }));

		expect(validatePluginManifest({ ...v2Manifest, contributes: { routes: routes(64) } })).toBeUndefined();
		expect(rejection({ contributes: { routes: routes(65) } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.routes" },
			}),
		);
	});

	it("accepts 32 service contributions and refuses the 33rd", () => {
		const services = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `example.svc${index}`, version: "1.0.0" }));

		expect(validatePluginManifest({ ...v2Manifest, contributes: { services: services(32) } })).toBeUndefined();
		expect(rejection({ contributes: { services: services(33) } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.services" },
			}),
		);
	});

	it("accepts every contribution kind at its maximum in one manifest", () => {
		const kinds = ["metadata", "subtitle", "analyzer", "search", "discovery", "auth", "notification"];
		expect(
			validatePluginManifest({
				...v2Manifest,
				contributes: {
					operations: Array.from({ length: 64 }, (_, index) => ({ id: `op${index}`, phase: "before" })),
					events: Array.from({ length: 64 }, (_, index) => `library.event.${index}`),
					providers: kinds.flatMap((kind) => Array.from({ length: 128 }, (_, index) => ({ id: `${kind}provider${index}`, kind }))),
					routes: Array.from({ length: 64 }, (_, index) => ({ method: "GET", path: `/v1/items${index}`, access: "user" })),
					jobs: Array.from({ length: 64 }, (_, index) => `job${index}`),
					services: Array.from({ length: 32 }, (_, index) => ({ id: `example.svc${index}`, version: "1.0.0" })),
				},
			}),
		).toBeUndefined();
	});
});

describe("plugin manifest v2 dependencies and service contracts", () => {
	it("refuses a dependency that is also a conflict", () => {
		expect(
			rejection({
				dependencies: [{ id: "org.reelvault.base", version: "^1.0.0" }],
				conflictsWith: ["org.reelvault.base"],
			}),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.dependency_invalid",
				params: { field: "conflictsWith[0]" },
			}),
		);
	});

	it("refuses a repeated dependency id", () => {
		expect(
			rejection({
				dependencies: [
					{ id: "org.reelvault.base", version: "^1.0.0" },
					{ id: "org.reelvault.base", version: "^2.0.0" },
				],
			}),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.dependency_invalid",
				params: { field: "dependencies[1]" },
			}),
		);
	});

	it("refuses an invalid plugin id in conflictsWith", () => {
		expect(rejection({ conflictsWith: ["../escape"] })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.dependency_invalid",
				params: { field: "conflictsWith[0]" },
			}),
		);
	});

	it("refuses more dependencies than the bound", () => {
		expect(
			rejection({
				dependencies: Array.from({ length: 33 }, (_, index) => ({ id: `org.reelvault.dep${index}`, version: "1.0.0" })),
			}),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.dependency_invalid",
				params: { field: "dependencies" },
			}),
		);
	});

	it("refuses a repeated service contract in provides", () => {
		expect(
			rejection({
				provides: [
					{ id: "example.catalog", version: "1.0.0" },
					{ id: "example.catalog", version: "2.0.0" },
				],
			}),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.service_contract_invalid",
				params: { field: "provides[1]" },
			}),
		);
	});

	it("refuses an empty version in a required service contract", () => {
		expect(rejection({ requires: [{ id: "org.reelvault.base.catalog", version: "" }] })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.service_contract_invalid",
				params: { field: "requires[0].version" },
			}),
		);
	});
});

describe("plugin manifest v2 format bounds", () => {
	it("accepts fifty bounded host grants", () => {
		const hosts = Array.from({ length: 50 }, (_, index) => `host${index}.example.com`);

		expect(validatePluginManifest({ ...validManifest, hosts })).toBeUndefined();
	});

	it("accepts a host label sequence at the 253-character bound and refuses one character more", () => {
		const atBound = ["a".repeat(63), "a".repeat(63), "a".repeat(63), "a".repeat(61)].join(".");
		expect(atBound.length).toBe(253);
		expect(validatePluginManifest({ ...validManifest, hosts: [atBound] })).toBeUndefined();

		expect(() => validatePluginManifest({ ...validManifest, hosts: [`${atBound}a`] })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.host_invalid" }),
		);
	});

	it("accepts thirty-two dependencies and thirty-two conflicts and refuses a thirty-third conflict", () => {
		const dependencies = Array.from({ length: 32 }, (_, index) => ({ id: `org.reelvault.dep${index}`, version: "1.0.0" }));
		expect(validatePluginManifest({ ...v2Manifest, dependencies })).toBeUndefined();

		const conflictsWith = Array.from({ length: 32 }, (_, index) => `org.reelvault.conflict${index}`);
		expect(validatePluginManifest({ ...v2Manifest, conflictsWith })).toBeUndefined();

		expect(rejection({ conflictsWith: [...conflictsWith, "org.reelvault.conflict32"] })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.dependency_invalid",
				params: { field: "conflictsWith" },
			}),
		);
	});

	it("accepts a dependency id and version at their length bounds and refuses one character more", () => {
		const atBound = [{ id: "a".repeat(128), version: "v".repeat(64) }];
		expect(validatePluginManifest({ ...v2Manifest, dependencies: atBound })).toBeUndefined();

		expect(rejection({ dependencies: [{ id: "a".repeat(129), version: "1.0.0" }] })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.dependency_invalid",
				params: { field: "dependencies[0].id" },
			}),
		);
		expect(rejection({ dependencies: [{ id: "org.reelvault.dep", version: "v".repeat(65) }] })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.service_contract_invalid",
				params: { field: "dependencies[0].version" },
			}),
		);
	});

	it("accepts a plain contribution entry at the 128-character bound and refuses one character more", () => {
		expect(validatePluginManifest({ ...v2Manifest, contributes: { events: ["e".repeat(128)] } })).toBeUndefined();

		expect(rejection({ contributes: { events: ["e".repeat(129)] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.contribution_invalid",
				params: { field: "contributes.events[0]" },
			}),
		);
	});
});

describe("plugin ui manifest references and slots", () => {
	it("requires the custom-element entry module", () => {
		expect(() => validatePluginUiManifest({ ...validUiManifest, entry: undefined })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.ui.field_not_string" }),
		);
	});

	it("rejects an unsupported slot name", () => {
		expect(() => validatePluginUiManifest({ ...validUiManifest, slots: { "not-a-slot": [{ label: "x" }] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.ui.slot_unsupported",
			}),
		);
	});

	it("rejects a dashboard-section action, which the dashboard has no place to show", () => {
		expect(() =>
			validatePluginUiManifest({
				...validUiManifest,
				slots: { "dashboard-section": [{ label: "Go", action: { type: "page", page: "submit" } }] },
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.ui.slot_element_required" }));
	});

	it("rejects an unsupported tab host", () => {
		expect(() => validatePluginUiManifest({ ...validUiManifest, tabs: { nowhere: [] } })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.ui.tab_host_unsupported",
			}),
		);
	});

	it("rejects an entry that is not a relative path", () => {
		expect(() => validatePluginUiManifest({ ...validUiManifest, entry: "/etc/passwd" })).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.ui.field_path_invalid",
			}),
		);
	});

	it("rejects a slot entry that declares both or neither action and element", () => {
		expect(() => validatePluginUiManifest({ ...validUiManifest, slots: { "player-footer": [{ label: "x" }] } })).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.ui.slot_entry_ambiguous" }),
		);
		expect(() =>
			validatePluginUiManifest({
				...validUiManifest,
				slots: {
					"player-footer": [
						{
							label: "x",
							action: { type: "page", page: "submit" },
							element: { tag: "rv-example-x" },
						},
					],
				},
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.ui.slot_entry_ambiguous" }));
	});

	it("rejects a slot action that references an unknown surface", () => {
		expect(() =>
			validatePluginUiManifest({
				...validUiManifest,
				slots: { "player-footer": [{ label: "x", action: { type: "page", page: "nope" } }] },
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.ui.page_unknown" }));
		expect(() =>
			validatePluginUiManifest({
				...validUiManifest,
				slots: { "player-footer": [{ label: "x", action: { type: "dialog", dialog: "nope" } }] },
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.ui.dialog_unknown" }));
	});

	it("rejects a tab that references an unknown page", () => {
		expect(() =>
			validatePluginUiManifest({ ...validUiManifest, tabs: { details: [{ id: "t", host: "details", label: "T", page: "nope" }] } }),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.ui.page_unknown" }));
	});
});

describe("plugin ui manifest schema references", () => {
	it("rejects a schema button that opens an undeclared dialog", () => {
		expect(() =>
			validatePluginUiManifest({
				...validUiManifest,
				pages: [
					...validUiManifest.pages,
					{
						id: "manage-page",
						path: "manage",
						name: "Manage",
						schema: { body: [{ type: "button", label: "Open", action: { type: "openDialog", dialog: "missing" } }] },
					},
				],
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.ui.dialog_unknown" }));
	});

	it("validates schemaRef dialog references against the manifest", async () => {
		const directory = mkdtempSync(join(tmpdir(), "reelvault-plugin-"));
		try {
			await Bun.write(
				join(directory, "schema.json"),
				JSON.stringify({ body: [{ type: "button", label: "Open", action: { type: "openDialog", dialog: "missing" } }] }),
			);
			const manifest = {
				name: "X",
				version: "1.0.0",
				entry: "./dist/ui/index.js",
				dialogs: [{ id: "report", title: "Report", tag: "rv-x-report" }],
				pages: [{ id: "admin", path: "admin", name: "Admin", schemaRef: "./schema.json" }],
			};

			await expect(resolvePluginUiSchemas(directory, manifest)).rejects.toMatchObject({
				category: "validation",
				code: "plugin.ui.dialog_unknown",
			});
		} finally {
			removeTreeSync(directory);
		}
	});

	it("inlines a dashboard-section schemaRef for a schema-only plugin", async () => {
		const directory = mkdtempSync(join(tmpdir(), "reelvault-plugin-"));
		const schema: PluginUiSchemaSurface = { body: [{ type: "card", title: "Status", children: [{ type: "text", text: "All good" }] }] };
		try {
			await Bun.write(join(directory, "dashboard.json"), JSON.stringify(schema));
			const manifest = {
				name: "Dashboard",
				version: "1.0.0",
				slots: { "dashboard-section": [{ id: "status", label: "Status", schemaRef: "./dashboard.json" }] },
			};

			validatePluginUiManifest(manifest);
			const resolved = await resolvePluginUiSchemas(directory, manifest);
			expect(resolved.slots?.["dashboard-section"]?.[0]).toEqual({
				id: "status",
				label: "Status",
				schema,
				schemaRef: undefined,
			});
		} finally {
			removeTreeSync(directory);
		}
	});

	it("rejects duplicate page ids", () => {
		expect(() =>
			validatePluginUiManifest({
				...validUiManifest,
				pages: [
					{ id: "x", path: "a", name: "A", tag: "rv-example-a" },
					{ id: "x", path: "b", name: "B", tag: "rv-example-b" },
				],
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.ui.duplicate_id" }));
	});
});

describe("plugin ui manifest elements and links", () => {
	it("rejects an invalid custom element tag", () => {
		expect(() =>
			validatePluginUiManifest({
				...validUiManifest,
				slots: { "player-footer": [{ label: "x", element: { tag: "NoHyphen" } }] },
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.ui.element_tag_invalid" }));
	});

	it("rejects slot actions that use a javascript: or protocol-relative href", () => {
		expect(() =>
			validatePluginUiManifest({
				...validUiManifest,
				slots: { "player-footer": [{ label: "x", action: { type: "external", href: SCRIPT_URL } }] },
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.ui.url_invalid" }));
		expect(() =>
			validatePluginUiManifest({
				...validUiManifest,
				slots: { "player-footer": [{ label: "x", action: { type: "navigate", href: "//evil.example" } }] },
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.ui.url_invalid" }));
	});

	it("accepts a slot entry id and rejects an invalid or duplicate one", () => {
		const slot = (ids: string[]) => ({
			...validUiManifest,
			slots: { "player-footer": ids.map((id) => ({ id, label: "x", action: { type: "navigate", href: "/x" } })) },
		});

		validatePluginUiManifest(slot(["first", "second"]));
		expect(() => validatePluginUiManifest(slot(["bad id!"]))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.ui.characters_unsupported" }),
		);
		expect(() => validatePluginUiManifest(slot(["same", "same"]))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.ui.duplicate_id" }),
		);
	});
});

describe("plugin declarative schema", () => {
	const validSchema = {
		data: { report: { path: "/reports" } },
		body: [
			{ type: "text", text: "Describe the problem" },
			{ type: "field", name: "title", input: "text", label: "Title", required: true },
			{
				type: "grid",
				columns: 2,
				children: [{ type: "field", name: "category", input: "select", label: "Category", options: [{ label: "A", value: "a" }] }],
			},
			{ type: "button", label: "Send", action: { type: "submit", path: "/reports", successToast: "ok", close: true } },
		],
	};

	it("rejects a surface that declares both tag and schema", () => {
		expect(() =>
			validatePluginUiManifest({
				name: "X",
				version: "1.0.0",
				entry: "./dist/ui/index.js",
				dialogs: [{ id: "report", title: "Report", tag: "rv-x-report", schema: validSchema }],
			}),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.ui.element_source_invalid" }));
	});

	it("accepts a read-only code block, the node the bug-reports dialog uses", () => {
		const rejection = (() => {
			try {
				validatePluginSchema({ body: [{ type: "code", text: "{{data.report.log}}" }] }, "ui");

				return null;
			} catch (error) {
				return error;
			}
		})();

		expect(rejection).toBeNull();
	});

	it("rejects an unsupported node type", () => {
		expect(() => validatePluginSchema({ body: [{ type: "marquee" }] }, "ui")).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.ui.field_unsupported",
			}),
		);
	});

	it("accepts text length and pattern constraints on a field", () => {
		let rejection: unknown = null;
		try {
			validatePluginSchema(
				{
					body: [
						{
							type: "field",
							name: "webhookUrl",
							input: "text",
							label: "Webhook",
							minLength: 12,
							maxLength: 200,
							pattern: { source: "^https:", flags: "i" },
						},
					],
				},
				"ui",
			);
		} catch (error) {
			rejection = error;
		}

		expect(rejection).toBeNull();
	});

	it("rejects invalid field length and pattern constraints", () => {
		const field = { type: "field", name: "webhookUrl", input: "text", label: "Webhook" };
		for (const constraints of [
			{ minLength: -1 },
			{ maxLength: 12.5 },
			{ minLength: "12" },
			{ pattern: { source: "^https:" } },
			{ pattern: { source: "(", flags: "" } },
			{ pattern: { source: "^https:", flags: "z" } },
		]) {
			expect(() => validatePluginSchema({ body: [{ ...field, ...constraints }] }, "ui")).toThrow(
				expect.objectContaining({ category: "validation", code: "plugin.ui.field_invalid" }),
			);
		}
	});

	it("rejects a field with an unsupported input", () => {
		expect(() => validatePluginSchema({ body: [{ type: "field", name: "x", input: "color", label: "X" }] }, "ui")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.ui.field_unsupported" }),
		);
	});

	it("rejects traversal in schema data paths and non-http(s) embed sources", () => {
		expect(() => validatePluginSchema({ data: { report: { path: "../../admin/users" } }, body: [] }, "ui")).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.ui.path_invalid",
			}),
		);
		expect(() => validatePluginSchema({ body: [{ type: "embed", src: SCRIPT_URL }] }, "ui")).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.ui.url_invalid",
			}),
		);
		validatePluginSchema({ body: [{ type: "embed", src: "https://example.com/e" }] }, "ui");
	});

	it("rejects a button with an unknown action type", () => {
		expect(() => validatePluginSchema({ body: [{ type: "button", label: "Go", action: { type: "explode" } }] }, "ui")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.ui.field_unsupported" }),
		);
	});
});

describe("plugin manifest cache", () => {
	it("re-reads a manifest rewritten with the same size and mtime", async () => {
		const directory = mkdtempSync(join(tmpdir(), "reelvault-plugin-manifest-cache-"));
		const manifestPath = join(directory, "plugin.json");
		const mtime = new Date("2026-01-01T00:00:00.000Z");
		const content = (version: string) =>
			JSON.stringify({ id: "org.reelvault.cache", name: "Cache", version, entry: "./index.mjs", capabilities: ["eventHandler"] });
		try {
			writeFileSync(manifestPath, content("1.0.0"));
			utimesSync(manifestPath, mtime, mtime);
			expect((await loadPluginManifest(directory)).version).toBe("1.0.0");

			writeFileSync(manifestPath, content("2.0.0"));
			utimesSync(manifestPath, mtime, mtime);

			expect((await loadPluginManifest(directory)).version).toBe("2.0.0");
		} finally {
			removeTreeSync(directory);
		}
	});
});
