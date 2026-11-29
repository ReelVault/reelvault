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
