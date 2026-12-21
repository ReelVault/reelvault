import {
	compareServiceVersions,
	isValidServiceRange,
	isValidServiceVersion,
	matchesServiceRange,
	type PluginCapabilityName,
	type PluginServiceContract,
	type PluginServiceDescriptor,
	type PluginServices,
	SERVICE_ID_PATTERN,
	type ServiceValue,
} from "@reelvault/sdk/plugin";

import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

/**
 * Live in-process service contracts published by plugin scopes.
 *
 * Service implementations are opaque values owned by the providing plugin:
 * this registry never clones, wraps, validates or time-boxes them. They are
 * **trusted plugin code, not a sandbox**. Only the `pluginService` capability
 * gate in the host factory grants access; unloading the provider removes its
 * registrations, and consumers are NOT reloaded — `require` fails closed.
 */
interface ServiceRegistration {
	pluginId: string;
	version: string;
	implementation: unknown;
}

class PluginServiceRegistry {
	private readonly byId = new Map<string, Map<string, ServiceRegistration>>();

	/** Publishes one exact contract version; the returned function withdraws only that registration. */
	provide(pluginId: string, contract: PluginServiceContract, implementation: unknown): () => void {
		const id = contract.id;
		const version = contract.version;
		if (typeof id !== "string" || !SERVICE_ID_PATTERN.test(id)) {
			throw new DomainError("validation", `Invalid plugin service id: ${id}`, {
				code: "plugin.service_invalid_id",
				params: { id },
			});
		}
		if (typeof version !== "string" || !isValidServiceVersion(version)) {
			throw new DomainError("validation", `Invalid version for plugin service ${id}: ${version}`, {
				code: "plugin.service_invalid_version",
				params: { id, version },
			});
		}

		let versions = this.byId.get(id);
		if (!versions) {
			versions = new Map();
			this.byId.set(id, versions);
		}
		if (versions.has(version)) {
			throw new DomainError("conflict", `Plugin service ${id}@${version} is already provided`, {
				code: "plugin.service_duplicate",
				params: { id, version },
			});
		}

		const registration: ServiceRegistration = { pluginId, version, implementation };
		versions.set(version, registration);

		return () => {
			if (this.byId.get(id)?.get(version) !== registration) return;

			versions.delete(version);
			if (versions.size === 0) this.byId.delete(id);
		};
	}

	/** Highest matching version, or undefined. Throws a stable code for malformed ranges. */
	get<T>(id: string, range?: string): ServiceValue<T> | undefined;
	get(id: string, range?: string): unknown {
		this.assertRange(range);

		return this.findBest(id, range)?.implementation;
	}

	/** Like `get`, but distinguishes "nobody provides this id" from "no compatible version". */
	require<T>(id: string, range?: string): ServiceValue<T>;
	require(id: string, range?: string): unknown {
		const implementation = this.get(id, range);
		if (implementation !== undefined) return implementation;

		const versions = this.byId.get(id);
		if (!versions || versions.size === 0) {
			throw new DomainError("not_found", `Missing plugin service: ${id}`, {
				code: "plugin.service_missing",
				params: { id },
			});
		}
		throw new DomainError("validation", `No compatible version of plugin service ${id}: ${range ?? "any"}`, {
			code: "plugin.service_incompatible",
			params: { id, range: range ?? "" },
		});
	}

	/** Public metadata only — the opaque implementations are never exposed here. */
	list(): PluginServiceDescriptor[] {
		const descriptors: PluginServiceDescriptor[] = [];
		for (const [id, versions] of this.byId) {
			for (const [version, registration] of versions) {
				descriptors.push({ id, version, pluginId: registration.pluginId });
			}
		}

		return descriptors.toSorted((a, b) => a.id.localeCompare(b.id) || compareServiceVersions(b.version, a.version));
	}

	/** Drops every service of a plugin on disable/unload/failed load. */
	offPlugin(pluginId: string): void {
		for (const [id, versions] of this.byId) {
			for (const [version, registration] of versions) {
				if (registration.pluginId === pluginId) versions.delete(version);
			}
			if (versions.size === 0) this.byId.delete(id);
		}
	}

	private assertRange(range: string | undefined): void {
		if (isValidServiceRange(range)) return;

		throw new DomainError("validation", `Invalid plugin service range: ${range ?? ""}`, {
			code: "plugin.service_invalid_range",
			params: { range: range ?? "" },
		});
	}

	private findBest(id: string, range: string | undefined): ServiceRegistration | undefined {
		const versions = this.byId.get(id);
		if (!versions) return undefined;

		let best: ServiceRegistration | undefined;
		for (const registration of versions.values()) {
			if (!matchesServiceRange(registration.version, range)) continue;
			if (!best || compareServiceVersions(registration.version, best.version) > 0) best = registration;
		}

		return best;
	}
}

export const pluginServicesBus = new PluginServiceRegistry();

/**
 * Binds the service namespace to one plugin scope. Every method goes through
 * the `pluginService` capability gate before touching the registry.
 */
export function buildServicesCapability(
	pluginId: string,
	scope: { useCapability(capability: PluginCapabilityName): void },
): PluginServices {
	const guarded = <T>(run: () => T): T => {
		scope.useCapability("pluginService");

		return run();
	};

	return {
		provide: (contract, implementation) =>
			guarded(() => {
				if (!isRecord(contract) || typeof contract.id !== "string" || typeof contract.version !== "string") {
					throw new DomainError("validation", "Invalid plugin service contract", { code: "plugin.service_invalid_id" });
				}
				if (implementation === undefined) {
					throw new DomainError("validation", "Invalid plugin service contract: implementation is missing", {
						code: "plugin.service_contract_invalid",
						params: { id: contract.id, version: contract.version },
					});
				}

				return pluginServicesBus.provide(pluginId, { id: contract.id, version: contract.version }, implementation);
			}),
		get: (id, range) => guarded(() => pluginServicesBus.get(id, range)),
		require: (id, range) => guarded(() => pluginServicesBus.require(id, range)),
		list: () => guarded(() => pluginServicesBus.list()),
	};
}
