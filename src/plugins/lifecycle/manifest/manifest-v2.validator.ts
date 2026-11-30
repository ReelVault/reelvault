import { PLUGIN_CAPABILITY_SET, type PluginManifest } from "@reelvault/sdk/plugin";
import { isPluginChecksum } from "@/plugins/shared/plugin.constants";
import { MIB } from "@/utils/bytes.utils";
import { DomainError } from "@/utils/domain.errors";
import { isFiniteNumber, isNonEmptyString, isRecord } from "@/utils/type.utils";

type QuotaName = keyof NonNullable<PluginManifest["quotas"]>;

/** Format limits on admin-installed manifest data, independent of host hardware. */
const MAX_PERMISSIONS = 32;
const MAX_HOSTS = 50;
const MAX_HOST_LENGTH = 253;
const MAX_CONTRIBUTIONS = 128;
const MAX_DEPENDENCIES = 32;
const MAX_SERVICE_CONTRACTS = 32;
const MAX_ID_LENGTH = 128;
const MAX_VERSION_LENGTH = 64;

const CONTRIBUTION_KINDS: ReadonlySet<string> = new Set([
	"metadata",
	"subtitle",
	"analyzer",
	"search",
	"discovery",
	"auth",
	"notification",
]);
const ROUTE_ACCESS: ReadonlySet<string> = new Set(["public", "user", "admin"]);
const OPERATION_PHASES: ReadonlySet<string> = new Set(["before", "around", "after"]);
const OPERATION_ID_PATTERN = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)*$/;
// Mirrors SERVICE_ID_PATTERN from @reelvault/sdk/plugin, kept local so validation
// does not depend on a rebuilt SDK dist.
const SERVICE_ID_PATTERN = /^[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z](?:[a-z0-9-]*[a-z0-9])?)*$/;
const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Hosts are plain domains with an optional scheme and port — a path changes what a grant means. */
const HOST_NAME_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const HOST_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);
/** Base64url signature without padding; the digest algorithm is agreed with the catalog, not chosen here. */
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{32,512}$/;

/** Quota ceilings keep a manifest from claiming limits above what the host can enforce. */
const QUOTA_MAX = {
	storageBytes: 1024 * MIB,
	httpRequestsPerMinute: 10_000,
	cpuMsPerCall: 300_000,
	memoryBytes: 512 * MIB,
} as const satisfies Readonly<Record<QuotaName, number>>;

/** Validates the optional fields of the v2 manifest contract; omitted fields keep their v1 meaning. */
export function validateManifestV2(value: Record<string, unknown>): void {
	validateApiVersion(value.apiVersion);
	validateIsolation(value.isolation);
	validatePermissions(value.permissions);
	validatePermissionCoverage(value);
	validateContributions(value.contributes);
	validateDependencies(value.dependencies, value.conflictsWith);
	validateServiceContracts(value.provides, "provides");
	validateServiceContracts(value.requires, "requires");
	validateHosts(value.hosts);
	validateQuotas(value.quotas);
	validateDigest(value.checksum, "checksum", isPluginChecksum);
	validateDigest(value.signature, "signature", (signature) => SIGNATURE_PATTERN.test(signature));
}

/** Diagnostic rendering of an untrusted field; JSON keeps objects readable without `[object Object]`. */
function display(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value);
}

function validateApiVersion(value: unknown): void {
	if (value === undefined) return;

	if (value !== 1 && value !== 2) {
		throw new DomainError("validation", `Plugin manifest apiVersion ${display(value)} is not supported`, {
			code: "plugin.api_version_unsupported",
			params: { version: display(value) },
		});
	}
}

function validateIsolation(value: unknown): void {
	if (value === undefined || value === "in-process") return;

	throw new DomainError("validation", `Plugin manifest isolation ${display(value)} is not supported in 1.4.0`, {
		code: "plugin.isolation_unsupported",
		params: { isolation: display(value), supported: "in-process" },
	});
}

function validatePermissions(value: unknown): void {
	if (value === undefined) return;
	if (!Array.isArray(value))
		throw new DomainError("validation", "Plugin manifest permissions must be an array", {
			code: "plugin.permissions_not_array",
		});
	if (value.length > MAX_PERMISSIONS)
		throw new DomainError("validation", `Plugin manifest declares more than ${MAX_PERMISSIONS} permissions`, {
			code: "plugin.permissions_too_many",
			params: { max: MAX_PERMISSIONS },
		});

	const seen = new Set<string>();
	for (const entry of value) {
		if (!isRecord(entry))
			throw new DomainError("validation", "Plugin manifest permission must be an object", {
				code: "plugin.permission_not_object",
			});

		const name = entry.name;
		if (!isNonEmptyString(name))
			throw new DomainError("validation", "Plugin manifest permission must name a capability", {
				code: "plugin.permission_name_invalid",
			});
		if (!PLUGIN_CAPABILITY_SET.has(name))
			throw new DomainError("validation", `Plugin manifest requests unknown permission '${name}'`, {
				code: "plugin.permission_unsupported",
				params: { name },
			});
		if (seen.has(name))
			throw new DomainError("validation", `Plugin manifest repeats permission '${name}'`, {
				code: "plugin.permission_duplicate",
				params: { name },
			});
		if (!isNonEmptyString(entry.reason))
			throw new DomainError("validation", `Plugin manifest permission '${name}' needs a reason`, {
				code: "plugin.permission_reason_empty",
				params: { name },
			});

		seen.add(name);
	}
}

/**
 * A v2 plugin must request consent for every capability it declares. A v1
 * plugin keeps the legacy behaviour: its capabilities are shown to the admin
 * and auto-granted, because v1 predates the permission model.
 */
function validatePermissionCoverage(value: Record<string, unknown>): void {
	if (value.apiVersion !== 2) return;

	const capabilities = value.capabilities;
	if (!Array.isArray(capabilities)) return;
	const permissions = value.permissions;
	if (!Array.isArray(permissions)) {
		throw new DomainError("validation", "Plugin manifest apiVersion 2 requires permissions for every capability", {
			code: "plugin.permission_required",
		});
	}

	const granted = new Set<string>();
	for (const entry of permissions) {
		if (isRecord(entry) && isNonEmptyString(entry.name)) granted.add(entry.name);
	}

	for (const capability of capabilities) {
		if (!isNonEmptyString(capability) || granted.has(capability)) continue;

		throw new DomainError("validation", `Plugin manifest apiVersion 2 is missing a permission for '${capability}'`, {
			code: "plugin.permission_missing",
			params: { capability },
		});
	}
}

function contributionError(message: string, field: string): DomainError {
	return new DomainError("validation", message, {
		code: "plugin.contribution_invalid",
		params: { field },
	});
}

function dependencyError(message: string, field: string): DomainError {
	return new DomainError("validation", message, {
		code: "plugin.dependency_invalid",
		params: { field },
	});
}

function serviceContractError(message: string, field: string): DomainError {
	return new DomainError("validation", message, {
		code: "plugin.service_contract_invalid",
		params: { field },
	});
}

function assertContributionArray(value: unknown, field: string, max: number): unknown[] {
	if (!Array.isArray(value)) throw contributionError(`Plugin manifest ${field} must be an array`, field);
	if (value.length > max) throw contributionError(`Plugin manifest ${field} has too many entries`, field);

	return value;
}

function assertContributionId(value: unknown, field: string): string {
	if (!isNonEmptyString(value) || value.length > MAX_ID_LENGTH || !OPERATION_ID_PATTERN.test(value)) {
		throw contributionError(`Plugin manifest ${field} is not a valid identifier`, field);
	}

	return value;
}

function assertPluginId(value: unknown, field: string): string {
	if (!isNonEmptyString(value) || value.length > MAX_ID_LENGTH || !PLUGIN_ID_PATTERN.test(value)) {
		throw dependencyError(`Plugin manifest ${field} is not a valid plugin id`, field);
	}

	return value;
}

function assertServiceId(value: unknown, field: string): string {
	if (!isNonEmptyString(value) || value.length > MAX_ID_LENGTH || !SERVICE_ID_PATTERN.test(value)) {
		throw serviceContractError(`Plugin manifest ${field} is not a valid service id`, field);
	}

	return value;
}

function assertVersion(value: unknown, message: string, field: string): string {
	if (!isNonEmptyString(value) || value.length > MAX_VERSION_LENGTH) throw serviceContractError(message, field);

	return value;
}

function validateContributions(value: unknown): void {
	if (value === undefined) return;
	if (!isRecord(value)) throw contributionError("Plugin manifest contributes must be an object", "contributes");

	const operations = validateOperationContributions(value.operations);
	const events = validateContributionIds(value.events, "contributes.events", 64);
	const providers = validateProviderContributions(value.providers);
	const routes = validateRouteContributions(value.routes);
	const jobs = validateContributionIds(value.jobs, "contributes.jobs", 32);
	validateUiContribution(value.ui);
	const services = validateServiceContributions(value.services);

	if (operations + events + providers + routes + jobs + services > MAX_CONTRIBUTIONS) {
		throw contributionError(`Plugin manifest contributes more than ${MAX_CONTRIBUTIONS} entries`, "contributes");
	}
}

function validateOperationContributions(value: unknown): number {
	if (value === undefined) return 0;
	const entries = assertContributionArray(value, "contributes.operations", 64);
	const seen = new Set<string>();
	for (const [index, entry] of entries.entries()) {
		const field = `contributes.operations[${index}]`;
		if (!isRecord(entry)) throw contributionError(`Plugin manifest ${field} must be an object`, field);

		const id = assertContributionId(entry.id, `${field}.id`);
		if (typeof entry.phase !== "string" || !OPERATION_PHASES.has(entry.phase)) {
			throw contributionError(`Plugin manifest ${field}.phase is unsupported`, `${field}.phase`);
		}
		if (entry.priority !== undefined && !(isFiniteNumber(entry.priority) && Number.isInteger(entry.priority))) {
			throw contributionError(`Plugin manifest ${field}.priority must be an integer`, `${field}.priority`);
		}
		const key = `${id}:${entry.phase}`;
		if (seen.has(key)) throw contributionError(`Plugin manifest ${field} is registered more than once`, field);
		seen.add(key);
	}

	return entries.length;
}

function validateContributionIds(value: unknown, field: string, max: number): number {
	if (value === undefined) return 0;
	const entries = assertContributionArray(value, field, max);
	const seen = new Set<string>();
	for (const [index, entry] of entries.entries()) {
		const entryField = `${field}[${index}]`;
		if (!isNonEmptyString(entry) || entry.length > MAX_ID_LENGTH)
			throw contributionError(`Plugin manifest ${entryField} is invalid`, entryField);
		if (seen.has(entry)) throw contributionError(`Plugin manifest ${entryField} is registered more than once`, entryField);
		seen.add(entry);
	}

	return entries.length;
}

function validateProviderContributions(value: unknown): number {
	if (value === undefined) return 0;
	const entries = assertContributionArray(value, "contributes.providers", 32);
	const seen = new Set<string>();
	for (const [index, entry] of entries.entries()) {
		const field = `contributes.providers[${index}]`;
		if (!isRecord(entry)) throw contributionError(`Plugin manifest ${field} must be an object`, field);

		const id = assertContributionId(entry.id, `${field}.id`);
		if (typeof entry.kind !== "string" || !CONTRIBUTION_KINDS.has(entry.kind)) {
			throw contributionError(`Plugin manifest ${field}.kind is unsupported`, `${field}.kind`);
		}
		const key = `${id}:${entry.kind}`;
		if (seen.has(key)) throw contributionError(`Plugin manifest ${field} is registered more than once`, field);
		seen.add(key);
	}

	return entries.length;
}

function validateRouteContributions(value: unknown): number {
	if (value === undefined) return 0;
	const entries = assertContributionArray(value, "contributes.routes", 64);
	const seen = new Set<string>();
	for (const [index, entry] of entries.entries()) {
		const field = `contributes.routes[${index}]`;
		if (!isRecord(entry)) throw contributionError(`Plugin manifest ${field} must be an object`, field);

		if (!(isNonEmptyString(entry.method) && isNonEmptyString(entry.path) && entry.path.startsWith("/"))) {
			throw contributionError(`Plugin manifest ${field} has an invalid method or path`, field);
		}
		if (typeof entry.access !== "string" || !ROUTE_ACCESS.has(entry.access)) {
			throw contributionError(`Plugin manifest ${field}.access is unsupported`, `${field}.access`);
		}
		const key = `${entry.method.toUpperCase()}:${entry.path}`;
		if (seen.has(key)) throw contributionError(`Plugin manifest ${field} is registered more than once`, field);
		seen.add(key);
	}

	return entries.length;
}

function validateUiContribution(value: unknown): void {
	if (value === undefined) return;
	if (!(isNonEmptyString(value) && value.startsWith("./"))) {
		throw contributionError("Plugin manifest contributes.ui must be a relative path starting with './'", "contributes.ui");
	}
}

function validateServiceContributions(value: unknown): number {
	if (value === undefined) return 0;
	const entries = assertContributionArray(value, "contributes.services", MAX_SERVICE_CONTRACTS);
	for (const [index, entry] of entries.entries()) {
		const field = `contributes.services[${index}]`;
		if (!isRecord(entry)) throw contributionError(`Plugin manifest ${field} must be an object`, field);
		assertServiceId(entry.id, `${field}.id`);
		assertVersion(entry.version, `Plugin manifest ${field}.version must be a non-empty string`, `${field}.version`);
	}

	return entries.length;
}

function validateDependencies(dependencies: unknown, conflictsWith: unknown): void {
	const dependencyIds = collectDependencyIds(dependencies);
	if (conflictsWith === undefined) return;
	if (!Array.isArray(conflictsWith)) throw dependencyError("Plugin manifest conflictsWith must be an array", "conflictsWith");
	if (conflictsWith.length > MAX_DEPENDENCIES) throw dependencyError("Plugin manifest has too many conflicts", "conflictsWith");

	const conflictIds = new Set<string>();
	for (const [index, entry] of conflictsWith.entries()) {
		const field = `conflictsWith[${index}]`;
		const id = assertPluginId(entry, field);
		if (conflictIds.has(id)) throw dependencyError(`Plugin manifest ${field} repeats a conflict`, field);
		if (dependencyIds.has(id)) throw dependencyError(`Plugin manifest ${field} is both a dependency and a conflict`, field);
		conflictIds.add(id);
	}
}

function collectDependencyIds(value: unknown): Set<string> {
	const ids = new Set<string>();
	if (value === undefined) return ids;
	if (!Array.isArray(value)) throw dependencyError("Plugin manifest dependencies must be an array", "dependencies");
	if (value.length > MAX_DEPENDENCIES) throw dependencyError("Plugin manifest has too many dependencies", "dependencies");

	for (const [index, entry] of value.entries()) {
		const field = `dependencies[${index}]`;
		if (!isRecord(entry)) throw dependencyError(`Plugin manifest ${field} must be an object`, field);

		const id = assertPluginId(entry.id, `${field}.id`);
		assertVersion(entry.version, `Plugin manifest ${field}.version must be a non-empty string`, `${field}.version`);
		if (entry.optional !== undefined && typeof entry.optional !== "boolean") {
			throw dependencyError(`Plugin manifest ${field}.optional must be a boolean`, `${field}.optional`);
		}
		if (ids.has(id)) throw dependencyError(`Plugin manifest ${field} repeats a dependency`, field);
		ids.add(id);
	}

	return ids;
}

function validateServiceContracts(value: unknown, fieldName: "provides" | "requires"): void {
	if (value === undefined) return;
	if (!Array.isArray(value)) throw serviceContractError(`Plugin manifest ${fieldName} must be an array`, fieldName);
	if (value.length > MAX_SERVICE_CONTRACTS) throw serviceContractError(`Plugin manifest ${fieldName} has too many entries`, fieldName);

	const seen = new Set<string>();
	for (const [index, entry] of value.entries()) {
		const field = `${fieldName}[${index}]`;
		if (!isRecord(entry)) throw serviceContractError(`Plugin manifest ${field} must be an object`, field);

		const id = assertServiceId(entry.id, `${field}.id`);
		assertVersion(entry.version, `Plugin manifest ${field}.version must be a non-empty string`, `${field}.version`);
		if (seen.has(id)) throw serviceContractError(`Plugin manifest ${field} repeats a service`, field);
		seen.add(id);
	}
}

function validateHosts(value: unknown): void {
	if (value === undefined) return;
	if (!Array.isArray(value))
		throw new DomainError("validation", "Plugin manifest hosts must be an array", { code: "plugin.hosts_not_array" });
	if (value.length > MAX_HOSTS)
		throw new DomainError("validation", `Plugin manifest declares more than ${MAX_HOSTS} hosts`, {
			code: "plugin.hosts_too_many",
			params: { max: MAX_HOSTS },
		});

	for (const entry of value) assertHost(entry);
}

function assertHost(value: unknown): void {
	if (!isNonEmptyString(value) || value.length > MAX_HOST_LENGTH || value.startsWith("//")) throw hostInvalid(value);
	if (value.includes("*"))
		throw new DomainError("validation", `Plugin manifest host '${value}' uses a wildcard`, {
			code: "plugin.host_wildcard_unsupported",
			params: { host: value },
		});

	let hostname: string;
	try {
		const url = new URL(value.includes("://") ? value : `https://${value}`);
		if (!HOST_PROTOCOLS.has(url.protocol) || url.pathname !== "/" || url.search || url.hash || url.username || url.password)
			throw new Error("not a plain http(s) host");
		hostname = url.hostname;
	} catch (error) {
		throw new DomainError("validation", `Plugin manifest host '${value}' is not a valid http(s) host`, {
			cause: error,
			code: "plugin.host_invalid",
			params: { host: value },
		});
	}

	if (!HOST_NAME_PATTERN.test(hostname)) throw hostInvalid(value);
}

function hostInvalid(value: unknown): DomainError {
	return new DomainError("validation", `Plugin manifest host '${display(value)}' is invalid`, {
		code: "plugin.host_invalid",
		params: { host: display(value) },
	});
}

function validateQuotas(value: unknown): void {
	if (value === undefined) return;
	if (!isRecord(value))
		throw new DomainError("validation", "Plugin manifest quotas must be an object", { code: "plugin.quotas_not_object" });

	for (const [name, max] of Object.entries(QUOTA_MAX)) {
		const quota = value[name];
		if (quota === undefined) continue;

		if (!isFiniteNumber(quota) || quota <= 0 || quota > max)
			throw new DomainError("validation", `Plugin manifest quota '${name}' must be between 0 and ${max}`, {
				code: "plugin.quota_invalid",
				params: { field: `quotas.${name}`, max },
			});
	}
}

function validateDigest(value: unknown, field: "checksum" | "signature", isValid: (value: string) => boolean): void {
	if (value === undefined) return;
	if (typeof value !== "string" || !isValid(value))
		throw new DomainError("validation", `Plugin manifest ${field} has an unsupported format`, {
			code: `plugin.${field}_invalid`,
			params: { field },
		});
}
