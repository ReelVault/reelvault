import { join } from "node:path";

import {
	type ConfigDefinition,
	PLUGIN_CAPABILITY_SET,
	PLUGIN_ID_PATTERN,
	PLUGIN_SLOT_NAMES,
	type PluginConfig,
	type PluginConfigParseOptions,
	type PluginManifest,
	type PluginSeasonalEvent,
	type PluginSlotContribution,
	type PluginSlotName,
	type PluginUiManifest,
	type PluginUiSchemaSurface,
} from "@reelvault/sdk/plugin";

import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError } from "@/utils/errors/domain.errors";
import { getFileStats, readJsonFile } from "@/utils/filesystem/file.utils";
import { isValidSemver } from "@/utils/release/semver.utils";
import { isRecord } from "@/utils/types/type.utils";

import { validatePluginCsp } from "./manifest/csp.validator";
import {
	assertNonEmptyString,
	assertRelativeString,
	assertSafeHref,
	assertStringArray,
	assertUnique,
	resolvePluginPath,
} from "./manifest/manifest-fields.validator";
import { validateManifestV2 } from "./manifest/manifest-v2.validator";
import { SCHEMA_MAX_BYTES, validatePluginSchema } from "./manifest/schema.validator";
import { assertUniqueEventIds, validateSeasonalEvent } from "./manifest/seasonal-events.validator";

const CAPABILITY_NAMES: ReadonlySet<string> = PLUGIN_CAPABILITY_SET;
/** A manifest is a small descriptor; a package cannot make boot buffer a 500 MB JSON file. */
const MAX_MANIFEST_BYTES = 256 * 1024;

export function validatePluginManifest(value: unknown): asserts value is PluginManifest {
	if (!isRecord(value)) throw new DomainError("validation", "Plugin manifest must be an object", { code: "plugin.manifest_not_object" });

	assertNonEmptyString(value.id, "id");
	if (!PLUGIN_ID_PATTERN.test(value.id)) {
		throw new DomainError("validation", `Plugin manifest id contains unsupported characters: ${value.id}`, {
			code: "plugin.id_invalid",
			params: { id: value.id },
		});
	}

	assertNonEmptyString(value.name, "name");
	assertNonEmptyString(value.version, "version");
	assertRelativeString(value.entry, "entry");

	assertStringArray(value.capabilities, "capabilities");
	if (value.capabilities.length === 0)
		throw new DomainError("validation", "Plugin manifest capabilities must not be empty", { code: "plugin.capabilities_empty" });

	assertUnique(value.capabilities, "capabilities");
	for (const capability of value.capabilities) {
		if (!CAPABILITY_NAMES.has(capability)) {
			throw new DomainError("validation", `Plugin manifest has unsupported capability '${capability}'`, {
				code: "plugin.capability_unsupported",
				params: { capability },
			});
		}
	}

	if (value.description !== undefined) assertNonEmptyString(value.description, "description");

	if (value.homepage !== undefined) assertSafeHref(value.homepage, "homepage");

	if (value.license !== undefined) assertNonEmptyString(value.license, "license");

	if (value.minServerVersion !== undefined) {
		assertNonEmptyString(value.minServerVersion, "minServerVersion");
		if (!isValidSemver(value.minServerVersion)) {
			throw new DomainError("validation", `Plugin manifest minServerVersion must be a semantic version: ${value.minServerVersion}`, {
				code: "plugin.min_server_version_invalid",
				params: { value: value.minServerVersion },
			});
		}
	}

	if (value.csp !== undefined) validatePluginCsp(value.csp);

	validateManifestV2(value);
}

/**
 * The parsed manifest of a plugin directory, keyed by the file's (size, mtime).
 *
 * The manifest is read and validated on every admin request that shows a
 * plugin, so the parse is cached until the file changes. The timestamp keeps
 * its sub-millisecond precision: a manifest rewritten in the same millisecond
 * (the version bump of an upgrade) must not read as unchanged.
 */
const manifestCache = new MemoryCache<{ signature: string; manifest: PluginManifest }>({
	ttlMs: -1, // the file signature is the freshness check
	maxSize: 64,
	name: "plugin.manifests",
});

export async function loadPluginManifest(pluginDir: string, options?: { fresh?: boolean | undefined }): Promise<PluginManifest> {
	const manifestPath = join(pluginDir, "plugin.json");
	const stats = await getFileStats(manifestPath);
	const signature = stats ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}` : "missing";
	const cached = manifestCache.get(manifestPath);
	if (!options?.fresh && cached?.signature === signature) return cached.manifest;

	const manifest = await readJsonFile<unknown>(manifestPath, { maxSize: MAX_MANIFEST_BYTES });
	if (!manifest)
		throw new DomainError("validation", `Plugin is missing a valid plugin.json: ${manifestPath}`, { code: "plugin.manifest_missing" });

	validatePluginManifest(manifest);
	manifestCache.set(manifestPath, { signature, manifest });

	return manifest;
}

export function resolvePluginEntry(pluginDir: string, manifest: PluginManifest): string {
	return resolvePluginPath(pluginDir, manifest.entry, "entry");
}

/** Loads a `schemaRef` file, validates it and returns the schema surface. */
async function loadResolvedSchema(
	pluginDir: string,
	ref: string,
	field: string,
	dialogIds: ReadonlySet<string>,
): Promise<PluginUiSchemaSurface> {
	const refPath = resolvePluginPath(pluginDir, ref, `${field}.schemaRef`);
	const raw = await readJsonFile<unknown>(refPath, { maxSize: SCHEMA_MAX_BYTES });
	if (raw === null)
		throw new DomainError("validation", `Plugin ui.json ${field}.schemaRef is missing or unreadable: ${ref}`, {
			code: "plugin.ui.schema_ref_missing",
			params: { field: `${field}.schemaRef`, ref },
		});

	validatePluginSchema(raw, `${field}.schema`, dialogIds);

	return raw;
}

/** Inlines every `schemaRef` of one surface list (pages or dialogs) so the client gets renderable schemas. */
async function resolveSurfaceSchemas<T extends { schemaRef?: string | undefined }>(
	entries: readonly T[] | undefined,
	pluginDir: string,
	field: string,
	dialogIds: ReadonlySet<string>,
): Promise<T[] | undefined> {
	if (!entries) return undefined;

	return await Promise.all(
		entries.map(async (entry, index) => {
			if (!entry.schemaRef) return entry;

			const schema = await loadResolvedSchema(pluginDir, entry.schemaRef, `${field}[${index}]`, dialogIds);

			return { ...entry, schema, schemaRef: undefined };
		}),
	);
}

/** Inlines every slot `schemaRef` so schema-only plugins can render without an entry bundle. */
async function resolveSlotSchemas(
	slots: Partial<Record<PluginSlotName, PluginSlotContribution[]>>,
	pluginDir: string,
	dialogIds: ReadonlySet<string>,
): Promise<Partial<Record<PluginSlotName, PluginSlotContribution[]>>> {
	const resolved: Partial<Record<PluginSlotName, PluginSlotContribution[]>> = {};
	for (const slot of PLUGIN_SLOT_NAMES) {
		const contributions = slots[slot];
		if (!contributions) continue;

		const entries = await resolveSurfaceSchemas(contributions, pluginDir, `ui.slots.${slot}`, dialogIds);
		if (entries) resolved[slot] = entries;
	}

	return resolved;
}

/** Reads each event file and joins it with the events declared inline. */
async function resolveSeasonalEvents(manifest: PluginUiManifest, pluginDir: string): Promise<PluginSeasonalEvent[] | undefined> {
	if (!manifest.seasonalEventFiles) return manifest.seasonalEvents;

	const loaded = await Promise.all(
		manifest.seasonalEventFiles.map(async (ref) => {
			const refPath = resolvePluginPath(pluginDir, ref, "ui.seasonalEventFiles[]");
			const raw = await readJsonFile<unknown>(refPath, { maxSize: SCHEMA_MAX_BYTES });
			validateSeasonalEvent(raw, `ui.seasonalEventFiles(${ref})`);

			return raw;
		}),
	);
	const events = [...(manifest.seasonalEvents ?? []), ...loaded];
	assertUniqueEventIds(events);

	return events;
}

/**
 * Inlines every `schemaRef` into the manifest so the client receives renderable
 * schemas in the aggregated UI manifest (no extra fetch, role filtering applies).
 */
export async function resolvePluginUiSchemas(pluginDir: string, manifest: PluginUiManifest): Promise<PluginUiManifest> {
	const dialogIds = new Set((manifest.dialogs ?? []).map((dialog) => dialog.id));
	// awaits: sequential — pages, dialogs and slots resolve in the original surface order
	const pages = await resolveSurfaceSchemas(manifest.pages, pluginDir, "ui.pages", dialogIds);
	const dialogs = await resolveSurfaceSchemas(manifest.dialogs, pluginDir, "ui.dialogs", dialogIds);
	let slots: Partial<Record<PluginSlotName, PluginSlotContribution[]>> | undefined;
	if (manifest.slots) slots = await resolveSlotSchemas(manifest.slots, pluginDir, dialogIds);

	const seasonalEvents = await resolveSeasonalEvents(manifest, pluginDir);
	const { seasonalEventFiles: _inlined, ...declared } = manifest;

	return {
		...declared,
		...(seasonalEvents ? { seasonalEvents } : {}),
		...(pages ? { pages } : {}),
		...(dialogs ? { dialogs } : {}),
		...(slots ? { slots } : {}),
	};
}

export function validatePluginConfig(config: unknown, definition?: ConfigDefinition, options?: PluginConfigParseOptions): PluginConfig {
	const validated = definition ? definition.parse(config, options) : config;
	if (!isRecord(validated))
		throw new DomainError("validation", "Plugin configuration must be an object", { code: "plugin.config_not_object" });

	return validated;
}
