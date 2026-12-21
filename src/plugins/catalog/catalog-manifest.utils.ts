import { PLUGIN_ID_PATTERN } from "@reelvault/sdk/plugin";

import { isPluginChecksum } from "@/plugins/shared/plugin.constants";
import { MIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isValidSemver } from "@/utils/release/semver.utils";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";

/** The repository seeded into a fresh server so the catalog is never empty. */
export const OFFICIAL_PLUGIN_REPOSITORY = {
	name: "ReelVault Official",
	url: "https://raw.githubusercontent.com/ReelVault/plugins/main/dist/reelvault-catalog.json",
} as const;

export const PLUGIN_CATALOG_API_VERSION = 1 as const;

export const PLUGIN_CATALOG_CATEGORIES = ["metadata", "subtitles", "automation", "integrations", "ui", "other"] as const;

export type PluginCatalogCategory = (typeof PLUGIN_CATALOG_CATEGORIES)[number];

const HTTPS_URL_PATTERN = /^https:\/\/\S+$/;
const MAX_MANIFEST_BYTES = 5 * MIB;
const MAX_PLUGINS = 500;
const MAX_VERSIONS_PER_PLUGIN = 50;
const MAX_DATE_LENGTH = 40;
const MAX_CHANGELOG_LENGTH = 4000;
const PLUGIN_CATALOG_CATEGORY_SET: ReadonlySet<string> = new Set(PLUGIN_CATALOG_CATEGORIES);

export function isHttpsUrl(value: string): boolean {
	return value.length <= 2048 && HTTPS_URL_PATTERN.test(value);
}

export function isPluginCatalogCategory(value: string): value is PluginCatalogCategory {
	return PLUGIN_CATALOG_CATEGORY_SET.has(value);
}

/**
 * A previously published version of a plugin — same invariants as the top-level
 * entry. The top-level fields always describe the latest release; `versions[]`
 * is the installable archive for rolling back.
 */
export interface PluginCatalogVersionEntry {
	version: string;
	date?: string;
	changelog?: string;
	/** Oldest server release allowed to install this version — omitted = no floor. */
	minServerVersion?: string;
	downloadUrl: string;
	checksum: string;
}

export interface PluginCatalogEntry {
	id: string;
	name: string;
	version: string;
	description?: string;
	category: PluginCatalogCategory;
	homepage?: string;
	iconUrl?: string;
	changelog?: string;
	/** Oldest server release allowed to install the latest version — omitted = no floor. */
	minServerVersion?: string;
	downloadUrl: string;
	checksum: string;
	date?: string;
	capabilities?: string[];
	versions?: PluginCatalogVersionEntry[];
}

export interface PluginCatalogManifest {
	apiVersion: typeof PLUGIN_CATALOG_API_VERSION;
	name: string;
	plugins: PluginCatalogEntry[];
}

/** A catalog candidate narrowed to what an install needs — latest entry or a published historical version. */
export interface ResolvedCatalogCandidate {
	id: string;
	version: string;
	/** Present when the resolved entry declares a server-version floor. */
	minServerVersion?: string;
	downloadUrl: string;
	checksum: string;
}

/**
 * Resolves the archive to install. Without an explicit version this is the
 * plugin's latest entry; a version may come from either the top-level entry or
 * its published `versions[]` history (rollback).
 */
export function resolveCatalogCandidate(
	plugins: PluginCatalogEntry[],
	pluginId: string,
	version: string | undefined,
): ResolvedCatalogCandidate | undefined {
	const toCandidate = (plugin: PluginCatalogEntry): ResolvedCatalogCandidate => ({
		id: plugin.id,
		version: plugin.version,
		...(plugin.minServerVersion ? { minServerVersion: plugin.minServerVersion } : {}),
		downloadUrl: plugin.downloadUrl,
		checksum: plugin.checksum,
	});

	const latest = plugins.find((plugin) => plugin.id === pluginId);
	if (!version) return latest ? toCandidate(latest) : undefined;

	for (const plugin of plugins) {
		if (plugin.id !== pluginId) continue;

		if (plugin.version === version) return toCandidate(plugin);

		const archived = plugin.versions?.find((entry) => entry.version === version);
		if (archived) {
			return {
				id: plugin.id,
				version: archived.version,
				...(archived.minServerVersion ? { minServerVersion: archived.minServerVersion } : {}),
				downloadUrl: archived.downloadUrl,
				checksum: archived.checksum,
			};
		}
	}

	return undefined;
}

/** Where a catalog validation error points: one field of a plugin entry (`index`), or a field of the catalog itself. */
interface CatalogField {
	index?: number | undefined;
	field: string;
}

/** A validation error about one field; with an entry index the translated code names the entry and the field. */
function fieldError(where: CatalogField, reason: string): DomainError {
	if (where.index === undefined) {
		return new DomainError("validation", `Catalog field '${where.field}' ${reason}`, {
			code: "plugin.catalog_field_invalid",
			params: { field: where.field },
		});
	}

	return new DomainError("validation", `Catalog plugin #${where.index}: '${where.field}' ${reason}`, {
		code: "plugin.catalog_entry_invalid",
		params: { index: where.index, field: where.field },
	});
}

/**
 * Parses and validates a catalog manifest (`reelvault-catalog.json`).
 * Catalog entries are advisory until install time — the archive checksum is
 * verified against the download and the unpacked `plugin.json` re-validated
 * by the installer, so a lying manifest can only mislabel, not bypass.
 */
export function parsePluginCatalogManifest(raw: string): PluginCatalogManifest {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (error) {
		throw new DomainError("validation", "Catalog manifest is not valid JSON", { cause: error, code: "plugin.catalog_not_json" });
	}

	if (!isRecord(value))
		throw new DomainError("validation", "Catalog manifest must be a JSON object", { code: "plugin.catalog_not_object" });

	assertVersion(value.apiVersion);
	const name = assertString(value.name, { field: "name" }, 200);
	if (!Array.isArray(value.plugins)) {
		throw new DomainError("validation", "Catalog manifest field 'plugins' must be an array", {
			code: "plugin.catalog_field_not_array",
			params: { field: "plugins" },
		});
	}

	if (value.plugins.length > MAX_PLUGINS) {
		throw new DomainError("validation", `Catalog manifest lists more than ${MAX_PLUGINS} plugins`, {
			code: "plugin.catalog_too_many_plugins",
			params: { max: MAX_PLUGINS },
		});
	}

	const plugins = value.plugins.map((entry, index) => validateEntry(entry, index));

	return { apiVersion: PLUGIN_CATALOG_API_VERSION, name, plugins };
}

function assertVersion(apiVersion: unknown): void {
	if (apiVersion !== PLUGIN_CATALOG_API_VERSION) {
		throw new DomainError("validation", `Unsupported catalog apiVersion: ${String(apiVersion)} (expected ${PLUGIN_CATALOG_API_VERSION})`, {
			code: "plugin.catalog_api_version_unsupported",
			params: { version: String(apiVersion), expected: PLUGIN_CATALOG_API_VERSION },
		});
	}
}

function validateEntry(entry: unknown, index: number): PluginCatalogEntry {
	if (!isRecord(entry)) {
		throw new DomainError("validation", `Catalog plugin #${index} must be an object`, {
			code: "plugin.catalog_entry_not_object",
			params: { index },
		});
	}

	const where = (field: string): CatalogField => ({ index, field });

	const id = assertString(entry.id, where("id"), 128);
	if (!PLUGIN_ID_PATTERN.test(id)) {
		throw new DomainError("validation", `Catalog plugin #${index}: 'id' has an unsupported identifier format`, {
			code: "plugin.catalog_id_invalid",
			params: { index },
		});
	}

	const name = assertString(entry.name, where("name"), 200);
	const { version, downloadUrl, checksum } = assertReleaseFields(entry, where);

	const categoryValue = entry.category === undefined ? "other" : entry.category;
	if (typeof categoryValue !== "string" || !isPluginCatalogCategory(categoryValue)) {
		throw new DomainError("validation", `Catalog plugin #${index}: 'category' must be one of: ${PLUGIN_CATALOG_CATEGORIES.join(", ")}`, {
			code: "plugin.catalog_category_invalid",
			params: { index, categories: PLUGIN_CATALOG_CATEGORIES.join(", ") },
		});
	}

	const capabilities = assertOptionalStringArray(entry.capabilities, where("capabilities"));
	const versions = validateVersions(entry.versions, version, index);

	return {
		id,
		name,
		version,
		category: categoryValue,
		downloadUrl,
		checksum,
		...optionalString(entry.description, where("description"), 1000),
		...optionalHttpsUrl(entry.homepage, where("homepage")),
		...optionalHttpsUrl(entry.iconUrl, where("iconUrl")),
		...optionalString(entry.changelog, where("changelog"), MAX_CHANGELOG_LENGTH),
		...optionalIsoDate(entry.date, where("date")),
		...optionalMinServerVersion(entry.minServerVersion, where("minServerVersion")),
		...(capabilities ? { capabilities } : {}),
		...(versions ? { versions } : {}),
	};
}

/**
 * Validates the optional version history. Every entry must satisfy the same
 * invariants as the top-level entry and versions must be unique across the
 * whole plugin — including the latest version itself, which lives at the
 * top level only.
 */
function validateVersions(value: unknown, latestVersion: string, index: number): PluginCatalogVersionEntry[] | undefined {
	if (value === undefined || value === null) return undefined;

	if (!Array.isArray(value)) {
		throw new DomainError("validation", `Catalog plugin #${index}: invalid 'versions' array`, {
			code: "plugin.catalog_versions_not_array",
			params: { index },
		});
	}

	if (value.length > MAX_VERSIONS_PER_PLUGIN) {
		throw new DomainError("validation", `Catalog plugin #${index}: 'versions' lists more than ${MAX_VERSIONS_PER_PLUGIN} entries`, {
			code: "plugin.catalog_versions_too_many",
			params: { index, max: MAX_VERSIONS_PER_PLUGIN },
		});
	}

	const seen = new Set([latestVersion]);
	const versions: PluginCatalogVersionEntry[] = [];
	for (const item of value) {
		if (!isRecord(item)) {
			throw new DomainError("validation", `Catalog plugin #${index}: invalid version entry`, {
				code: "plugin.catalog_version_entry_invalid",
				params: { index },
			});
		}

		const where = (field: string): CatalogField => ({ index, field: `versions.${field}` });

		const { version, downloadUrl, checksum } = assertReleaseFields(item, where);

		if (seen.has(version)) {
			throw new DomainError("validation", `Catalog plugin #${index}: duplicate version '${version}'`, {
				code: "plugin.catalog_version_duplicate",
				params: { index, version },
			});
		}

		seen.add(version);

		const parsed: PluginCatalogVersionEntry = {
			version,
			downloadUrl,
			checksum,
			...optionalMinServerVersion(item.minServerVersion, where("minServerVersion")),
		};
		if (item.date !== undefined && item.date !== null) {
			parsed.date = assertIsoDate(item.date, where("date"));
		}

		if (item.changelog !== undefined && item.changelog !== null) {
			parsed.changelog = assertString(item.changelog, where("changelog"), MAX_CHANGELOG_LENGTH);
		}

		versions.push(parsed);
	}

	return versions.length > 0 ? versions : undefined;
}

/** Version/downloadUrl/checksum invariants shared by the latest entry and every published version entry. */
function assertReleaseFields(
	fields: Record<string, unknown>,
	where: (field: string) => CatalogField,
): { version: string; downloadUrl: string; checksum: string } {
	const version = assertString(fields.version, where("version"), 32);
	if (!isValidSemver(version)) throw fieldError(where("version"), "must be semantic version");

	const downloadUrl = assertString(fields.downloadUrl, where("downloadUrl"), 2048);
	if (!isHttpsUrl(downloadUrl)) throw fieldError(where("downloadUrl"), "must be an https URL");

	const checksum = assertString(fields.checksum, where("checksum"), 71);
	if (!isPluginChecksum(checksum)) throw fieldError(where("checksum"), "must be 'sha256-' followed by 64 hex digits");

	return { version, downloadUrl, checksum };
}

/** Shared ISO-date rule for the latest entry and every published version entry. */
function assertIsoDate(value: unknown, where: CatalogField): string {
	const date = assertString(value, where, MAX_DATE_LENGTH);
	if (Number.isNaN(Date.parse(date))) throw fieldError(where, "must be an ISO date");

	return date;
}

function optionalIsoDate(value: unknown, where: CatalogField): Partial<Record<string, string>> {
	if (value === undefined || value === null) return {};

	return { [where.field]: assertIsoDate(value, where) };
}

/** Optional semver floor for the server running the install — absent/null = no floor. */
function optionalMinServerVersion(value: unknown, where: CatalogField): { minServerVersion: string } | Record<string, never> {
	if (value === undefined || value === null) return {};

	const version = assertString(value, where, 32);
	if (!isValidSemver(version)) throw fieldError(where, "must be semantic version");

	return { minServerVersion: version };
}

function assertString(value: unknown, where: CatalogField, maxLength: number): string {
	if (!isNonEmptyString(value)) throw fieldError(where, "must be a non-empty string");

	if (value.length > maxLength) throw fieldError(where, `exceeds ${maxLength} characters`);

	return value;
}

function optionalString(value: unknown, where: CatalogField, maxLength: number): Partial<Record<string, string>> {
	if (value === undefined || value === null) return {};

	if (typeof value !== "string" || value.length > maxLength) throw fieldError(where, "is invalid");

	return { [where.field]: value };
}

/**
 * `homepage`/`iconUrl` end up in the admin UI as `<a href>` / `<img src>`.
 * A hostile catalog repository could otherwise inject `javascript:`/`data:`;
 * require the same https-only rule as `downloadUrl`.
 */
function optionalHttpsUrl(value: unknown, where: CatalogField): Partial<Record<string, string>> {
	const result = optionalString(value, where, 2048);
	const url = result[where.field];
	if (url !== undefined && !isHttpsUrl(url)) throw fieldError(where, "must be an https URL");

	return result;
}

function assertOptionalStringArray(value: unknown, where: CatalogField): string[] | undefined {
	if (value === undefined || value === null) return undefined;

	if (!Array.isArray(value)) throw fieldError(where, "must be an array of strings");

	const items: string[] = [];
	for (const item of value) {
		if (!isNonEmptyString(item) || item.length > 128) throw fieldError(where, "must be an array of strings");

		items.push(item);
	}

	return items.length > 0 ? items : undefined;
}

export { MAX_MANIFEST_BYTES as PLUGIN_CATALOG_MAX_MANIFEST_BYTES };
