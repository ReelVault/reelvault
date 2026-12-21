import { afterEach, describe, expect, test } from "bun:test";

import type { PluginCapabilityName } from "@reelvault/sdk/plugin";

import { DomainError } from "@/utils/errors/domain.errors";

import { buildServicesCapability, pluginServicesBus } from "./plugin.services";

const PROVIDER_A = "org.example.provider-a";
const PROVIDER_B = "org.example.provider-b";

function failureCode(run: () => unknown): string | undefined {
	try {
		run();
	} catch (error) {
		return error instanceof DomainError ? error.code : undefined;
	}

	return undefined;
}

afterEach(() => {
	pluginServicesBus.offPlugin(PROVIDER_A);
	pluginServicesBus.offPlugin(PROVIDER_B);
});

describe("plugin service registry", () => {
	test("provides, resolves by range and lists descriptors without exposing implementations", () => {
		const older = { greet: (name: string) => `v1 ${name}` };
		const newer = { greet: (name: string) => `v2 ${name}` };
		const unregister = pluginServicesBus.provide(PROVIDER_A, { id: "org.example.greeter", version: "1.2.0" }, older);
		pluginServicesBus.provide(PROVIDER_B, { id: "org.example.greeter", version: "1.9.3" }, newer);
		pluginServicesBus.provide(PROVIDER_A, { id: "org.example.indexer", version: "0.1.0" }, { index: () => 1 });

		expect(pluginServicesBus.get("org.example.greeter")).toBe(newer);
		expect(pluginServicesBus.get("org.example.greeter", "1.2.0")).toBe(older);
		expect(pluginServicesBus.get("org.example.greeter", "^1.2.0")).toBe(newer);
		expect(pluginServicesBus.require("org.example.greeter", "1.2.0")).toBe(older);
		expect(pluginServicesBus.list()).toEqual([
			{ id: "org.example.greeter", version: "1.9.3", pluginId: PROVIDER_B },
			{ id: "org.example.greeter", version: "1.2.0", pluginId: PROVIDER_A },
			{ id: "org.example.indexer", version: "0.1.0", pluginId: PROVIDER_A },
		]);

		unregister();
		expect(pluginServicesBus.get("org.example.greeter", "1.2.0")).toBeUndefined();
		expect(pluginServicesBus.get("org.example.greeter", "^1.2.0")).toBe(newer);
	});

	test("refuses duplicate contract ids at the same version but allows parallel versions", () => {
		pluginServicesBus.provide(PROVIDER_A, { id: "org.example.store", version: "2.0.0" }, { value: 1 });

		expect(failureCode(() => pluginServicesBus.provide(PROVIDER_B, { id: "org.example.store", version: "2.0.0" }, { value: 2 }))).toBe(
			"plugin.service_duplicate",
		);
		const dispose = pluginServicesBus.provide(PROVIDER_B, { id: "org.example.store", version: "2.1.0" }, { value: 2 });
		expect(pluginServicesBus.get("org.example.store", "2.1.0")).toEqual({ value: 2 });

		dispose();
		expect(pluginServicesBus.get("org.example.store", "2.1.0")).toBeUndefined();
	});

	test("require distinguishes missing, incompatible and malformed ranges", () => {
		pluginServicesBus.provide(PROVIDER_A, { id: "org.example.store", version: "1.0.0" }, { value: 1 });

		expect(failureCode(() => pluginServicesBus.require("org.example.absent"))).toBe("plugin.service_missing");
		expect(failureCode(() => pluginServicesBus.require("org.example.store", "2.0.0"))).toBe("plugin.service_incompatible");
		expect(failureCode(() => pluginServicesBus.get("org.example.store", "~1.0.0"))).toBe("plugin.service_invalid_range");
		expect(failureCode(() => pluginServicesBus.require("org.example.store", "latest"))).toBe("plugin.service_invalid_range");
		expect(pluginServicesBus.get("org.example.store")).toEqual({ value: 1 });
	});

	test("refuses invalid contract ids and versions", () => {
		expect(failureCode(() => pluginServicesBus.provide(PROVIDER_A, { id: "Bad Id", version: "1.0.0" }, {}))).toBe(
			"plugin.service_invalid_id",
		);
		expect(failureCode(() => pluginServicesBus.provide(PROVIDER_A, { id: "org.example.store", version: "1.0" }, {}))).toBe(
			"plugin.service_invalid_version",
		);
		expect(pluginServicesBus.list()).toEqual([]);
	});

	test("offPlugin removes a provider's services and stale disposers cannot remove a replacement", () => {
		const first = { value: 1 };
		const dispose = pluginServicesBus.provide(PROVIDER_A, { id: "org.example.store", version: "1.0.0" }, first);
		expect(pluginServicesBus.require("org.example.store")).toBe(first);

		pluginServicesBus.offPlugin(PROVIDER_A);
		expect(failureCode(() => pluginServicesBus.require("org.example.store"))).toBe("plugin.service_missing");

		const replacement = { value: 2 };
		pluginServicesBus.provide(PROVIDER_B, { id: "org.example.store", version: "1.0.0" }, replacement);
		dispose();
		expect(pluginServicesBus.require("org.example.store")).toBe(replacement);
	});
});

describe("buildServicesCapability", () => {
	function scope(declared: readonly PluginCapabilityName[]): { useCapability(capability: PluginCapabilityName): void } {
		return {
			useCapability(capability) {
				if (!declared.includes(capability)) {
					throw new DomainError("validation", `capability ${capability} missing`, {
						code: "plugin.capability_undeclared",
					});
				}
			},
		};
	}

	test("all methods require the pluginService capability", () => {
		const services = buildServicesCapability(PROVIDER_A, scope([]));

		expect(failureCode(() => services.provide({ id: "org.example.store", version: "1.0.0" }, {}))).toBe("plugin.capability_undeclared");
		expect(failureCode(() => services.get("org.example.store"))).toBe("plugin.capability_undeclared");
		expect(failureCode(() => services.require("org.example.store"))).toBe("plugin.capability_undeclared");
		expect(failureCode(() => services.list())).toBe("plugin.capability_undeclared");
		expect(pluginServicesBus.list()).toEqual([]);
	});

	test("refuses an undefined implementation and leaves the service missing", () => {
		const services = buildServicesCapability(PROVIDER_A, scope(["pluginService"]));

		expect(() => services.provide({ id: "org.example.store", version: "1.0.0" }, undefined)).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.service_contract_invalid",
				params: { id: "org.example.store", version: "1.0.0" },
			}),
		);
		expect(services.list()).toEqual([]);
		expect(() => services.require("org.example.store")).toThrow(
			expect.objectContaining({
				category: "not_found",
				code: "plugin.service_missing",
				params: { id: "org.example.store" },
			}),
		);
	});

	test("granted methods publish under the plugin id and cleanup drops them", () => {
		const services = buildServicesCapability(PROVIDER_A, scope(["pluginService"]));
		services.provide({ id: "org.example.store", version: "1.0.0" }, { value: 3 });
		expect(services.list()).toEqual([{ id: "org.example.store", version: "1.0.0", pluginId: PROVIDER_A }]);
		expect(services.require("org.example.store")).toEqual({ value: 3 });

		pluginServicesBus.offPlugin(PROVIDER_A);
		expect(failureCode(() => services.require("org.example.store"))).toBe("plugin.service_missing");
	});
});
