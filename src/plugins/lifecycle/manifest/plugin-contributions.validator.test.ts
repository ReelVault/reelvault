import { expect, test } from "bun:test";

import type { PluginManifest } from "@reelvault/sdk/plugin";

import { DomainError } from "@/utils/errors/domain.errors";

import { assertRuntimeContributions, type RuntimeContributions } from "./plugin-contributions.validator";

const EMPTY: RuntimeContributions = { routes: [], events: [], jobs: [], operations: [], providers: [], services: [] };

function failureCode(manifest: Pick<PluginManifest, "id" | "contributes">, runtime: RuntimeContributions = EMPTY): string | undefined {
	try {
		assertRuntimeContributions(manifest, runtime);

		return undefined;
	} catch (error) {
		return error instanceof DomainError ? error.code : undefined;
	}
}

function mismatchParams(manifest: Pick<PluginManifest, "id" | "contributes">, runtime: RuntimeContributions) {
	try {
		assertRuntimeContributions(manifest, runtime);
	} catch (error) {
		return error instanceof DomainError ? error.params : undefined;
	}

	return undefined;
}

test("a manifest without contributes accepts any runtime registration", () => {
	const runtime: RuntimeContributions = {
		routes: [{ method: "GET", path: "/items", access: "user" }],
		events: ["library.scan.started"],
		jobs: ["refresh"],
		operations: [{ id: "search.query", phase: "before" }],
		providers: [{ id: "catalog", kind: "metadata" }],
		services: [{ id: "example.catalog", version: "1.0.0" }],
	};

	expect(failureCode({ id: "org.test" }, runtime)).toBeUndefined();
});

test("a manifest whose declared contributions match the runtime passes", () => {
	const manifest = {
		id: "org.test",
		contributes: {
			routes: [{ method: "GET", path: "/items", access: "user" }],
			events: ["library.scan.started"],
			jobs: ["refresh"],
			operations: [{ id: "search.query", phase: "before" }],
			providers: [{ id: "catalog", kind: "metadata" }],
			services: [{ id: "example.catalog", version: "1.0.0" }],
		},
	} satisfies Pick<PluginManifest, "id" | "contributes">;
	const runtime: RuntimeContributions = {
		routes: [{ method: "GET", path: "/items", access: "user" }],
		events: ["library.scan.started"],
		jobs: ["refresh"],
		operations: [{ id: "search.query", phase: "before" }],
		providers: [{ id: "catalog", kind: "metadata" }],
		services: [{ id: "example.catalog", version: "1.0.0" }],
	};

	expect(failureCode(manifest, runtime)).toBeUndefined();
});

test("a declared route that is not registered is refused with both counts", () => {
	const manifest = {
		id: "org.test",
		contributes: { routes: [{ method: "GET", path: "/declared", access: "user" }] },
	} satisfies Pick<PluginManifest, "id" | "contributes">;
	const runtime: RuntimeContributions = {
		...EMPTY,
		routes: [{ method: "GET", path: "/registered", access: "user" }],
	};

	expect(failureCode(manifest, runtime)).toBe("plugin.contributions_mismatch");
	expect(mismatchParams(manifest, runtime)).toMatchObject({ plugin: "org.test", kind: "routes", missing: 1, undeclared: 1 });
});

test("an undeclared public route is refused", () => {
	const manifest = {
		id: "org.test",
		contributes: { routes: [{ method: "GET", path: "/items", access: "user" }] },
	} satisfies Pick<PluginManifest, "id" | "contributes">;
	const runtime: RuntimeContributions = {
		...EMPTY,
		routes: [
			{ method: "GET", path: "/items", access: "user" },
			{ method: "GET", path: "/items", access: "public" },
		],
	};

	expect(mismatchParams(manifest, runtime)).toMatchObject({ kind: "routes", missing: 0, undeclared: 1 });
});

test("a declared event that is not subscribed is refused", () => {
	const manifest = {
		id: "org.test",
		contributes: { events: ["library.scan.started"] },
	} satisfies Pick<PluginManifest, "id" | "contributes">;

	expect(failureCode(manifest, { ...EMPTY, events: ["library.scan.completed"] })).toBe("plugin.contributions_mismatch");
});

test("a declared job that is not registered is refused", () => {
	const manifest = { id: "org.test", contributes: { jobs: ["refresh"] } } satisfies Pick<PluginManifest, "id" | "contributes">;

	expect(failureCode(manifest, { ...EMPTY, jobs: ["refresh", "extra"] })).toBe("plugin.contributions_mismatch");
});

test("a declared operation phase that is not registered is refused", () => {
	const manifest = {
		id: "org.test",
		contributes: { operations: [{ id: "search.query", phase: "before" }] },
	} satisfies Pick<PluginManifest, "id" | "contributes">;

	expect(failureCode(manifest, { ...EMPTY, operations: [{ id: "search.query", phase: "after" }] })).toBe("plugin.contributions_mismatch");
});

test("a declared provider id or kind that is not registered is refused", () => {
	const manifest = {
		id: "org.test",
		contributes: { providers: [{ id: "catalog", kind: "metadata" }] },
	} satisfies Pick<PluginManifest, "id" | "contributes">;

	expect(failureCode(manifest, { ...EMPTY, providers: [{ id: "catalog", kind: "subtitle" }] })).toBe("plugin.contributions_mismatch");
});

test("a declared service version that is not provided is refused", () => {
	const manifest = {
		id: "org.test",
		contributes: { services: [{ id: "example.catalog", version: "1.0.0" }] },
	} satisfies Pick<PluginManifest, "id" | "contributes">;

	expect(failureCode(manifest, { ...EMPTY, services: [{ id: "example.catalog", version: "2.0.0" }] })).toBe(
		"plugin.contributions_mismatch",
	);
});

test("an empty declaration refuses a runtime registration", () => {
	const manifest = { id: "org.test", contributes: { jobs: [] } } satisfies Pick<PluginManifest, "id" | "contributes">;

	expect(mismatchParams(manifest, { ...EMPTY, jobs: ["refresh"] })).toMatchObject({ kind: "jobs", missing: 0, undeclared: 1 });
});

test("provider kinds the host cannot observe are consent metadata, not a mismatch", () => {
	// Deprecated `search`/`discovery` have no host registration, and `notification`
	// channels register through the separate notificationChannel capability.
	for (const kind of ["search", "discovery", "notification"] as const) {
		const manifest = {
			id: "org.test",
			contributes: { providers: [{ id: `${kind}-provider`, kind }] },
		} satisfies Pick<PluginManifest, "id" | "contributes">;

		expect(failureCode(manifest, EMPTY)).toBeUndefined();
	}
});

test("a declared reconciled provider kind that is not registered is refused", () => {
	for (const kind of ["metadata", "subtitle", "analyzer", "auth"] as const) {
		const manifest = {
			id: "org.test",
			contributes: { providers: [{ id: "catalog", kind }] },
		} satisfies Pick<PluginManifest, "id" | "contributes">;

		expect(failureCode(manifest, EMPTY)).toBe("plugin.contributions_mismatch");
	}
});
