import {
	PLUGIN_CAPABILITY_SET,
	PLUGIN_CONTRIBUTION_LIMITS,
	PLUGIN_HOST_NAME_PATTERN,
	PLUGIN_ID_PATTERN,
	PLUGIN_ISOLATION_MODE_SET,
	PLUGIN_MANIFEST_MAX_CONFLICTS,
	PLUGIN_MANIFEST_MAX_DEPENDENCIES,
	PLUGIN_MANIFEST_MAX_HOST_LENGTH,
	PLUGIN_MANIFEST_MAX_HOSTS,
	PLUGIN_MANIFEST_MAX_ID_LENGTH,
	PLUGIN_MANIFEST_MAX_PERMISSIONS,
	PLUGIN_MANIFEST_MAX_SERVICES,
	PLUGIN_MANIFEST_MAX_VERSION_LENGTH,
	PLUGIN_OPERATION_ID_PATTERN,
	PLUGIN_OPERATION_PHASE_SET,
	PLUGIN_PROVIDER_KIND_MAXIMA,
	PLUGIN_PROVIDER_KINDS,
	PLUGIN_QUOTA_MAX,
	PLUGIN_ROUTE_ACCESS_LEVEL_SET,
	PLUGIN_SIGNATURE_PATTERN,
	SERVICE_ID_PATTERN,
} from "@reelvault/sdk/plugin";

import { isPluginChecksum } from "@/plugins/shared/plugin.constants";
import { DomainError } from "@/utils/errors/domain.errors";
import { isFiniteNumber, isNonEmptyString, isRecord } from "@/utils/types/type.utils";

import { validationError } from "./manifest-fields.validator";

/** Provider contribution kinds, derived from the SDK vocabulary (single source; order preserved). */
const CONTRIBUTION_KINDS: ReadonlySet<string> = new Set(PLUGIN_PROVIDER_KINDS);

/** Hosts are plain domains with an optional scheme and port — a path changes what a grant means. */
const HOST_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

/** Validates the optional fields of the v2 manifest contract; omitted fields keep their v1 meaning. */
export function validateManifestV2(value: Record<string, unknown>): void {
	validateApiVersion(value.apiVersion);
	validateIsolation(value.isolation);
	validatePermissions(value.permissions, value.apiVersion);
	validatePermissionCoverage(value);
	validateContributions(value.contributes);
	validateDependencies(value.dependencies, value.conflictsWith);
	validateServiceContracts(value.provides, "provides");
	validateServiceContracts(value.requires, "requires");
	validateHosts(value.hosts);
	validateQuotas(value.quotas);
	validateDigest(value.checksum, "checksum", isPluginChecksum);
	validateDigest(value.signature, "signature", (signature) => PLUGIN_SIGNATURE_PATTERN.test(signature));
}

/** Diagnostic rendering of an untrusted field; JSON keeps objects readable without `[object Object]`. */
function display(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value);
}

type FieldError = (message: string, field: string) => DomainError;

const contributionError: FieldError = (message, field) => validationError("plugin.contribution_invalid", message, { field });
const dependencyError: FieldError = (message, field) => validationError("plugin.dependency_invalid", message, { field });
const serviceContractError: FieldError = (message, field) => validationError("plugin.service_contract_invalid", message, { field });

function validateApiVersion(value: unknown): void {
	if (value === undefined || value === 1 || value === 2) return;

	throw validationError("plugin.api_version_unsupported", `Plugin manifest apiVersion ${display(value)} is not supported`, {
		version: display(value),
	});
}

function validateIsolation(value: unknown): void {
	if (value === undefined || (typeof value === "string" && PLUGIN_ISOLATION_MODE_SET.has(value))) return;

	throw validationError("plugin.isolation_unsupported", `Plugin manifest isolation ${display(value)} is not supported`, {
		isolation: display(value),
		supported: [...PLUGIN_ISOLATION_MODE_SET].join(","),
	});
}

function validatePermissions(value: unknown, apiVersion: unknown): void {
	if (value === undefined) return;
	if (apiVersion !== 2) {
		throw validationError("plugin.api_version_unsupported", "Plugin manifest permissions require apiVersion 2", {
			field: "permissions",
			required: 2,
		});
	}
	if (!Array.isArray(value)) throw validationError("plugin.permissions_not_array", "Plugin manifest permissions must be an array");
	if (value.length > PLUGIN_MANIFEST_MAX_PERMISSIONS)
		throw validationError(
			"plugin.permissions_too_many",
			`Plugin manifest declares more than ${PLUGIN_MANIFEST_MAX_PERMISSIONS} permissions`,
			{
				max: PLUGIN_MANIFEST_MAX_PERMISSIONS,
			},
		);

	const seen = new Set<string>();
	for (const entry of value) {
		if (!isRecord(entry)) throw validationError("plugin.permission_not_object", "Plugin manifest permission must be an object");

		const name = entry.name;
		if (!isNonEmptyString(name))
			throw validationError("plugin.permission_name_invalid", "Plugin manifest permission must name a capability");
		if (!PLUGIN_CAPABILITY_SET.has(name))
			throw validationError("plugin.permission_unsupported", `Plugin manifest requests unknown permission '${name}'`, { name });
		if (seen.has(name)) throw validationError("plugin.permission_duplicate", `Plugin manifest repeats permission '${name}'`, { name });
		if (!isNonEmptyString(entry.reason))
			throw validationError("plugin.permission_reason_empty", `Plugin manifest permission '${name}' needs a reason`, { name });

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
		throw validationError("plugin.permission_required", "Plugin manifest apiVersion 2 requires permissions for every capability");
	}

	const granted = new Set<string>();
	for (const entry of permissions) {
		if (isRecord(entry) && isNonEmptyString(entry.name)) granted.add(entry.name);
	}

	for (const capability of capabilities) {
		if (!isNonEmptyString(capability) || granted.has(capability)) continue;

		throw validationError("plugin.permission_missing", `Plugin manifest apiVersion 2 is missing a permission for '${capability}'`, {
			capability,
		});
	}
}

/** The one field-level rule language shared by every entry list below. */
type FieldCheck =
	{ kind: "id"; pattern: RegExp; noun: string } | { kind: "enum"; values: ReadonlySet<string> } | { kind: "integer" } | { kind: "version" };

type EntryRule =
	| { kind: "plain" }
	| { kind: "route" }
	| {
			kind: "object";
			fields: ReadonlyArray<readonly [name: string, check: FieldCheck]>;
			/** Reject an entry whose validated text fields repeat an earlier entry's. */
			dedupe?: boolean;
	  };

type ContributionRule =
	{ kind: "list"; max: number; entry: EntryRule; entryFail?: FieldError; kindMaxima?: Readonly<Record<string, number>> } | { kind: "ui" };

/**
 * The contribution kinds in validation order. Adding a kind is one row here,
 * not another copy of the same loop.
 */
const CONTRIBUTION_RULES: ReadonlyArray<readonly [name: string, rule: ContributionRule]> = [
	[
		"operations",
		{
			kind: "list",
			max: PLUGIN_CONTRIBUTION_LIMITS.operations,
			entry: {
				kind: "object",
				dedupe: true,
				fields: [
					["id", { kind: "id", pattern: PLUGIN_OPERATION_ID_PATTERN, noun: "identifier" }],
					["phase", { kind: "enum", values: PLUGIN_OPERATION_PHASE_SET }],
					["priority", { kind: "integer" }],
				],
			},
		},
	],
	["events", { kind: "list", max: PLUGIN_CONTRIBUTION_LIMITS.events, entry: { kind: "plain" } }],
	[
		"providers",
		{
			kind: "list",
			max: PLUGIN_CONTRIBUTION_LIMITS.providers,
			kindMaxima: PLUGIN_PROVIDER_KIND_MAXIMA,
			entry: {
				kind: "object",
				dedupe: true,
				fields: [
					["id", { kind: "id", pattern: PLUGIN_OPERATION_ID_PATTERN, noun: "identifier" }],
					["kind", { kind: "enum", values: CONTRIBUTION_KINDS }],
				],
			},
		},
	],
	["routes", { kind: "list", max: PLUGIN_CONTRIBUTION_LIMITS.routes, entry: { kind: "route" } }],
	["jobs", { kind: "list", max: PLUGIN_CONTRIBUTION_LIMITS.jobs, entry: { kind: "plain" } }],
	["ui", { kind: "ui" }],
	[
		"services",
		{
			kind: "list",
			max: PLUGIN_MANIFEST_MAX_SERVICES,
			entryFail: serviceContractError,
			entry: {
				kind: "object",
				fields: [
					["id", { kind: "id", pattern: SERVICE_ID_PATTERN, noun: "service id" }],
					["version", { kind: "version" }],
				],
			},
		},
	],
];

function validateContributions(value: unknown): void {
	if (value === undefined) return;
	if (!isRecord(value)) throw contributionError("Plugin manifest contributes must be an object", "contributes");

	let total = 0;
	for (const [name, rule] of CONTRIBUTION_RULES) {
		if (rule.kind === "ui") {
			validateUiContribution(value.ui);
		} else {
			total += validateContributionList(value[name], `contributes.${name}`, rule);
		}
	}

	if (total > PLUGIN_CONTRIBUTION_LIMITS.total)
		throw contributionError(`Plugin manifest contributes more than ${PLUGIN_CONTRIBUTION_LIMITS.total} entries`, "contributes");
}

function validateContributionList(
	value: unknown,
	field: string,
	rule: { max: number; entry: EntryRule; entryFail?: FieldError; kindMaxima?: Readonly<Record<string, number>> },
): number {
	if (value === undefined) return 0;
	if (!Array.isArray(value)) throw contributionError(`Plugin manifest ${field} must be an array`, field);
	if (value.length > rule.max) throw contributionError(`Plugin manifest ${field} has too many entries`, field);

	const fail = rule.entryFail ?? contributionError;
	const seen = new Set<string>();
	const kindCounts = new Map<string, number>();
	for (const [index, entry] of value.entries()) {
		const entryField = `${field}[${index}]`;
		const key = validateContributionEntry(entry, entryField, rule.entry, fail);
		if (key === undefined) continue;
		if (seen.has(key)) throw contributionError(`Plugin manifest ${entryField} is registered more than once`, entryField);
		seen.add(key);
		assertKindWithinMaximum(entry, field, rule.kindMaxima, kindCounts);
	}

	return value.length;
}

/** Counts entries by their `kind` field (providers) and refuses the entry past the per-kind maximum. */
function assertKindWithinMaximum(
	entry: unknown,
	field: string,
	kindMaxima: Readonly<Record<string, number>> | undefined,
	kindCounts: Map<string, number>,
): void {
	if (kindMaxima === undefined || !isRecord(entry) || typeof entry.kind !== "string") return;

	const count = (kindCounts.get(entry.kind) ?? 0) + 1;
	kindCounts.set(entry.kind, count);
	const max = kindMaxima[entry.kind];
	if (max !== undefined && count > max)
		throw contributionError(`Plugin manifest ${field} has too many entries of kind '${entry.kind}'`, field);
}

/** Returns the entry's dedupe key, or undefined when the kind has no uniqueness rule. */
function validateContributionEntry(entry: unknown, field: string, rule: EntryRule, fail: FieldError): string | undefined {
	if (rule.kind === "plain") {
		if (!isNonEmptyString(entry) || entry.length > PLUGIN_MANIFEST_MAX_ID_LENGTH)
			throw contributionError(`Plugin manifest ${field} is invalid`, field);
		return entry;
	}

	if (rule.kind === "route") {
		if (!isRecord(entry)) throw contributionError(`Plugin manifest ${field} must be an object`, field);
		if (!(isNonEmptyString(entry.method) && isNonEmptyString(entry.path) && entry.path.startsWith("/")))
			throw contributionError(`Plugin manifest ${field} has an invalid method or path`, field);
		assertOneOf(entry.access, PLUGIN_ROUTE_ACCESS_LEVEL_SET, `${field}.access`, contributionError);
		return `${entry.method.toUpperCase()}:${entry.path}`;
	}

	if (!isRecord(entry)) throw contributionError(`Plugin manifest ${field} must be an object`, field);
	const texts: string[] = [];
	for (const [name, check] of rule.fields) {
		const text = assertField(entry[name], `${field}.${name}`, check, fail);
		if (text !== undefined) texts.push(text);
	}

	return rule.dedupe ? texts.join(":") : undefined;
}

/** Validates one field and returns its text for checks that narrow to a string (ids, enum members). */
function assertField(value: unknown, field: string, check: FieldCheck, fail: FieldError): string | undefined {
	if (check.kind === "id") return assertIdentifier(value, field, check.pattern, check.noun, fail);
	if (check.kind === "enum") return assertOneOf(value, check.values, field, fail);

	if (check.kind === "integer") {
		if (value !== undefined && !(isFiniteNumber(value) && Number.isInteger(value)))
			throw fail(`Plugin manifest ${field} must be an integer`, field);
		return undefined;
	}

	assertVersion(value, field, fail);
	return undefined;
}

function assertIdentifier(value: unknown, field: string, pattern: RegExp, noun: string, fail: FieldError): string {
	if (!isNonEmptyString(value) || value.length > PLUGIN_MANIFEST_MAX_ID_LENGTH || !pattern.test(value))
		throw fail(`Plugin manifest ${field} is not a valid ${noun}`, field);
	return value;
}

function assertOneOf(value: unknown, allowed: ReadonlySet<string>, field: string, fail: FieldError): string {
	if (typeof value !== "string" || !allowed.has(value)) throw fail(`Plugin manifest ${field} is unsupported`, field);
	return value;
}

function validateUiContribution(value: unknown): void {
	if (value === undefined) return;
	if (!(isNonEmptyString(value) && value.startsWith("./")))
		throw contributionError("Plugin manifest contributes.ui must be a relative path starting with './'", "contributes.ui");
}

function validateDependencies(dependencies: unknown, conflictsWith: unknown): void {
	const dependencyIds = collectDependencyIds(dependencies);
	if (conflictsWith === undefined) return;
	if (!Array.isArray(conflictsWith)) throw dependencyError("Plugin manifest conflictsWith must be an array", "conflictsWith");
	if (conflictsWith.length > PLUGIN_MANIFEST_MAX_CONFLICTS)
		throw dependencyError("Plugin manifest has too many conflicts", "conflictsWith");

	const conflictIds = new Set<string>();
	for (const [index, entry] of conflictsWith.entries()) {
		const field = `conflictsWith[${index}]`;
		const id = assertIdentifier(entry, field, PLUGIN_ID_PATTERN, "plugin id", dependencyError);
		if (conflictIds.has(id)) throw dependencyError(`Plugin manifest ${field} repeats a conflict`, field);
		if (dependencyIds.has(id)) throw dependencyError(`Plugin manifest ${field} is both a dependency and a conflict`, field);
		conflictIds.add(id);
	}
}

function collectDependencyIds(value: unknown): Set<string> {
	const ids = new Set<string>();
	if (value === undefined) return ids;
	if (!Array.isArray(value)) throw dependencyError("Plugin manifest dependencies must be an array", "dependencies");
	if (value.length > PLUGIN_MANIFEST_MAX_DEPENDENCIES) throw dependencyError("Plugin manifest has too many dependencies", "dependencies");

	for (const [index, entry] of value.entries()) {
		const field = `dependencies[${index}]`;
		if (!isRecord(entry)) throw dependencyError(`Plugin manifest ${field} must be an object`, field);

		const id = assertIdentifier(entry.id, `${field}.id`, PLUGIN_ID_PATTERN, "plugin id", dependencyError);
		// Matches the historical behaviour: dependency versions report the service-contract code.
		assertVersion(entry.version, `${field}.version`, serviceContractError);
		if (entry.optional !== undefined && typeof entry.optional !== "boolean")
			throw dependencyError(`Plugin manifest ${field}.optional must be a boolean`, `${field}.optional`);
		if (ids.has(id)) throw dependencyError(`Plugin manifest ${field} repeats a dependency`, field);
		ids.add(id);
	}

	return ids;
}

function assertVersion(value: unknown, field: string, fail: FieldError): void {
	if (!isNonEmptyString(value) || value.length > PLUGIN_MANIFEST_MAX_VERSION_LENGTH)
		throw fail(`Plugin manifest ${field} must be a non-empty string`, field);
}

function validateServiceContracts(value: unknown, fieldName: "provides" | "requires"): void {
	if (value === undefined) return;
	if (!Array.isArray(value)) throw serviceContractError(`Plugin manifest ${fieldName} must be an array`, fieldName);
	if (value.length > PLUGIN_MANIFEST_MAX_SERVICES)
		throw serviceContractError(`Plugin manifest ${fieldName} has too many entries`, fieldName);

	const seen = new Set<string>();
	for (const [index, entry] of value.entries()) {
		const field = `${fieldName}[${index}]`;
		if (!isRecord(entry)) throw serviceContractError(`Plugin manifest ${field} must be an object`, field);

		const id = assertIdentifier(entry.id, `${field}.id`, SERVICE_ID_PATTERN, "service id", serviceContractError);
		assertVersion(entry.version, `${field}.version`, serviceContractError);
		if (seen.has(id)) throw serviceContractError(`Plugin manifest ${field} repeats a service`, field);
		seen.add(id);
	}
}

function validateHosts(value: unknown): void {
	if (value === undefined) return;
	if (!Array.isArray(value)) throw validationError("plugin.hosts_not_array", "Plugin manifest hosts must be an array");
	if (value.length > PLUGIN_MANIFEST_MAX_HOSTS)
		throw validationError("plugin.hosts_too_many", `Plugin manifest declares more than ${PLUGIN_MANIFEST_MAX_HOSTS} hosts`, {
			max: PLUGIN_MANIFEST_MAX_HOSTS,
		});

	for (const entry of value) assertHost(entry);
}

function assertHost(value: unknown): void {
	if (!isNonEmptyString(value) || value.length > PLUGIN_MANIFEST_MAX_HOST_LENGTH || value.startsWith("//")) throw hostInvalid(value);
	if (value.includes("*"))
		throw validationError("plugin.host_wildcard_unsupported", `Plugin manifest host '${value}' uses a wildcard`, { host: value });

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

	if (!PLUGIN_HOST_NAME_PATTERN.test(hostname)) throw hostInvalid(value);
}

function hostInvalid(value: unknown): DomainError {
	return validationError("plugin.host_invalid", `Plugin manifest host '${display(value)}' is invalid`, { host: display(value) });
}

function validateQuotas(value: unknown): void {
	if (value === undefined) return;
	if (!isRecord(value)) throw validationError("plugin.quotas_not_object", "Plugin manifest quotas must be an object");

	for (const [name, max] of Object.entries(PLUGIN_QUOTA_MAX)) {
		const quota = value[name];
		if (quota === undefined) continue;

		if (!isFiniteNumber(quota) || quota <= 0 || quota > max)
			throw validationError("plugin.quota_invalid", `Plugin manifest quota '${name}' must be between 0 and ${max}`, {
				field: `quotas.${name}`,
				max,
			});
	}
}

function validateDigest(value: unknown, field: "checksum" | "signature", isValid: (value: string) => boolean): void {
	if (value === undefined) return;
	if (typeof value !== "string" || !isValid(value))
		throw validationError(`plugin.${field}_invalid`, `Plugin manifest ${field} has an unsupported format`, { field });
}
