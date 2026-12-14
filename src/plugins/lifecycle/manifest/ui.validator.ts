import {
	PLUGIN_DIALOG_SIZES as PLUGIN_DIALOG_SIZE_VALUES,
	PLUGIN_SLOT_NAMES as PLUGIN_SLOT_NAME_VALUES,
	PLUGIN_TAB_HOST_NAMES as PLUGIN_TAB_HOST_NAME_VALUES,
	type PluginUiManifest,
} from "@reelvault/sdk/plugin";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";
import {
	assertKnownDialog,
	assertLocalizedText,
	assertNonEmptyString,
	assertOptionalStringRecord,
	assertOptionalType,
	assertRelativeString,
	assertSafeHref,
	assertUiId,
	optionalUiId,
	validationError,
} from "./manifest-fields.validator";
import { validatePlaybackPreRoll, validateSearchProvider } from "./providers.validator";
import { validatePluginSchema } from "./schema.validator";
import { validateSeasonalEventFields } from "./seasonal-events.validator";

const PLUGIN_SLOT_NAMES: ReadonlySet<string> = new Set(PLUGIN_SLOT_NAME_VALUES);

const PLUGIN_TAB_HOST_NAMES: ReadonlySet<string> = new Set(PLUGIN_TAB_HOST_NAME_VALUES);

const PLUGIN_DIALOG_SIZES: ReadonlySet<string> = new Set(PLUGIN_DIALOG_SIZE_VALUES);

/** Page paths are single URL segments mounted under `/plugins/<id>/page/`. */
const PLUGIN_UI_PAGE_PATH_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Custom element names must contain a hyphen and be lowercase (WHATWG custom elements spec). */
const CUSTOM_ELEMENT_NAME_PATTERN = /^[a-z][a-z0-9._]*-[a-z0-9._-]*$/;

export function validatePluginUiManifest(value: unknown): asserts value is PluginUiManifest {
	if (!isRecord(value)) throw validationError("plugin.ui.manifest_not_object", "Plugin ui.json must be an object");

	assertNonEmptyString(value.name, "ui.name");
	assertNonEmptyString(value.version, "ui.version");
	if (value.defaultLocale !== undefined) assertNonEmptyString(value.defaultLocale, "ui.defaultLocale");

	const declaredDialogIds = collectDeclaredDialogIds(value.dialogs);
	const pageIds = validateUiPages(value.pages, declaredDialogIds);
	const dialogIds = validateUiDialogs(value.dialogs, declaredDialogIds);
	if (value.tabs !== undefined) validateUiTabs(value.tabs, pageIds);

	if (value.slots !== undefined) validateUiSlots(value.slots, pageIds, dialogIds);

	if (value.playbackPreRoll !== undefined) validatePlaybackPreRoll(value.playbackPreRoll);

	if (value.searchProvider !== undefined) validateSearchProvider(value.searchProvider, pageIds);

	validateSeasonalEventFields(value.seasonalEvents, value.seasonalEventFiles);

	// `entry` is the module defining custom elements; required only when a surface
	// uses `tag` (schema-only plugins ship no bundle).
	if (value.entry !== undefined || uiManifestUsesTag(value)) assertRelativeString(value.entry, "ui.entry");
}

/** True when a surface entry renders a custom element (`tag`). */
const isSurfaceWithTag = (entry: unknown): boolean => isRecord(entry) && entry.tag !== undefined;

/** True when any page/dialog/slot surface renders a custom element (`tag`). */
function uiManifestUsesTag(value: Record<string, unknown>): boolean {
	if (Array.isArray(value.pages) && value.pages.some(isSurfaceWithTag)) return true;
	if (Array.isArray(value.dialogs) && value.dialogs.some(isSurfaceWithTag)) return true;

	const slots = isRecord(value.slots) ? value.slots : {};
	return Object.values(slots).some(
		(contributions) =>
			Array.isArray(contributions) &&
			contributions.some((entry) => isRecord(entry) && isRecord(entry.element) && entry.element.tag !== undefined),
	);
}

/** A UI surface entry whose id has been validated. */
type UiSurfaceEntry = Record<string, unknown> & { id: string };

/**
 * The entries of a UI surface list, checked for shape and unique ids. The
 * page- and dialog-specific rules run on the returned entries.
 */
function validatedUiSurfaces(entries: unknown, field: "pages" | "dialogs"): { ids: Set<string>; entries: UiSurfaceEntry[] } {
	const ids = new Set<string>();
	if (entries === undefined) return { ids, entries: [] };
	if (!Array.isArray(entries)) throw validationError("plugin.ui.field_not_array", `Plugin ui.json ${field} must be an array`, { field });

	const validated: UiSurfaceEntry[] = [];
	for (const entry of entries) {
		if (!isRecord(entry)) throw validationError("plugin.ui.entry_not_object", `Plugin ui.json ${field} entries must be objects`, { field });

		assertUiId(entry.id, `ui.${field}[].id`);
		if (ids.has(entry.id))
			throw validationError("plugin.ui.duplicate_id", `Plugin ui.json has duplicate ${field.slice(0, -1)} id '${entry.id}'`, {
				field,
				id: entry.id,
			});

		ids.add(entry.id);
		validated.push({ ...entry, id: entry.id });
	}

	return { ids, entries: validated };
}

function validateSurfaceEntry(entry: UiSurfaceEntry, field: string, kind: "page" | "dialog", dialogIds: ReadonlySet<string>): void {
	validateSurfaceDefinition(entry, field, dialogIds);
	assertOptionalType(entry.adminOnly, "boolean", `${kind} '${entry.id}' adminOnly`);
}

function validateUiPages(pages: unknown, dialogIds: ReadonlySet<string>): Set<string> {
	const { ids, entries } = validatedUiSurfaces(pages, "pages");

	for (const page of entries) {
		const id = page.id;
		if (typeof page.path !== "string" || !PLUGIN_UI_PAGE_PATH_PATTERN.test(page.path))
			throw validationError("plugin.ui.page_path_invalid", `Plugin ui.json page '${id}' has an invalid path`, { page: id });

		assertLocalizedText(page.name, `ui.pages.${id}.name`);
		if (page.icon !== undefined) assertNonEmptyString(page.icon, `ui.pages.${id}.icon`);
		validateSurfaceEntry(page, `ui.pages.${id}`, "page", dialogIds);

		if (page.nav !== undefined && page.nav !== false && page.nav !== "user" && page.nav !== "admin") {
			throw validationError("plugin.ui.page_nav_invalid", `Plugin ui.json page '${id}' nav must be 'user', 'admin' or false`, {
				page: id,
			});
		}

		assertOptionalType(page.priority, "number", `page '${id}' priority`);
	}

	return ids;
}

/**
 * Dialog ids collected before surface validation so a schema may reference any
 * declared dialog — forward references included. Dialog shapes are validated
 * separately; malformed entries are ignored here and rejected there.
 */
function collectDeclaredDialogIds(dialogs: unknown): Set<string> {
	const ids = new Set<string>();
	if (!Array.isArray(dialogs)) return ids;

	for (const dialog of dialogs) {
		if (isRecord(dialog) && isNonEmptyString(dialog.id)) ids.add(dialog.id);
	}

	return ids;
}

function validateUiDialogs(dialogs: unknown, dialogIds: ReadonlySet<string>): Set<string> {
	const { ids, entries } = validatedUiSurfaces(dialogs, "dialogs");

	for (const dialog of entries) {
		assertLocalizedText(dialog.title, `ui.dialogs.${dialog.id}.title`);
		if (dialog.icon !== undefined) assertNonEmptyString(dialog.icon, `ui.dialogs.${dialog.id}.icon`);
		if (dialog.size !== undefined && (typeof dialog.size !== "string" || !PLUGIN_DIALOG_SIZES.has(dialog.size))) {
			throw validationError("plugin.ui.dialog_size_invalid", `Plugin ui.json dialog '${dialog.id}' has an unsupported size`, {
				dialog: dialog.id,
			});
		}

		validateSurfaceEntry(dialog, `ui.dialogs.${dialog.id}`, "dialog", dialogIds);
	}

	return ids;
}

/** One record's array entries, rejecting anything that is not a list. */
function entriesArray(value: unknown, field: string, subject: string): unknown[] {
	if (!Array.isArray(value)) throw validationError("plugin.ui.field_not_array", `Plugin ui.json ${subject} must be an array`, { field });

	return value;
}

function validateUiTabs(tabs: unknown, pageIds: ReadonlySet<string>): void {
	if (!isRecord(tabs)) throw validationError("plugin.ui.field_not_object", "Plugin ui.json tabs must be an object", { field: "tabs" });

	for (const [host, contributions] of Object.entries(tabs)) {
		if (!PLUGIN_TAB_HOST_NAMES.has(host))
			throw validationError("plugin.ui.tab_host_unsupported", `Plugin ui.json has unsupported tab host '${host}'`, { host });

		for (const tab of entriesArray(contributions, `tabs.${host}`, `tab host '${host}'`)) {
			if (!isRecord(tab))
				throw validationError("plugin.ui.entry_not_object", `Plugin ui.json tab host '${host}' entries must be objects`, {
					field: `tabs.${host}`,
				});

			assertUiId(tab.id, `ui.tabs.${host}[].id`);
			if (tab.host !== host)
				throw validationError("plugin.ui.tab_host_mismatch", `Plugin ui.json tab '${tab.id}' host must match its group '${host}'`, {
					tab: tab.id,
					host,
				});

			assertLocalizedText(tab.label, `ui.tabs.${host}.${tab.id}.label`);
			if (tab.icon !== undefined) assertNonEmptyString(tab.icon, `ui.tabs.${host}.${tab.id}.icon`);

			assertNonEmptyString(tab.page, `ui.tabs.${host}.${tab.id}.page`);
			if (!pageIds.has(tab.page))
				throw validationError("plugin.ui.page_unknown", `Plugin ui.json tab '${tab.id}' references unknown page '${tab.page}'`, {
					page: tab.page,
				});

			assertOptionalType(tab.adminOnly, "boolean", `tab '${tab.id}' adminOnly`);
			assertOptionalType(tab.priority, "number", `tab '${tab.id}' priority`);
		}
	}
}

function validateUiSlots(slots: unknown, pageIds: ReadonlySet<string>, dialogIds: ReadonlySet<string>): void {
	if (!isRecord(slots)) throw validationError("plugin.ui.field_not_object", "Plugin ui.json slots must be an object", { field: "slots" });

	for (const [slot, contributions] of Object.entries(slots)) {
		if (!PLUGIN_SLOT_NAMES.has(slot))
			throw validationError("plugin.ui.slot_unsupported", `Plugin ui.json has unsupported slot '${slot}'`, { slot });

		const ids = new Set<string>();
		for (const contribution of entriesArray(contributions, `slots.${slot}`, `slot '${slot}'`)) {
			const id = validateUiSlotContribution(slot, contribution, pageIds, dialogIds);
			if (id === undefined) continue;

			if (ids.has(id))
				throw validationError("plugin.ui.duplicate_id", `Plugin ui.json slot '${slot}' declares the id '${id}' twice`, {
					field: `slots.${slot}`,
					id,
				});
			ids.add(id);
		}
	}
}

/** Exactly one of a slot entry's surface fields, as a tagged union the caller switches on. */
const SLOT_SOURCES = ["action", "element", "schema", "schemaRef"] as const;

type SlotKind = (typeof SLOT_SOURCES)[number];

function slotSource(contribution: Record<string, unknown>, slot: string): { kind: SlotKind; value: unknown } {
	const declared = SLOT_SOURCES.filter((source) => contribution[source] !== undefined);
	const kind = declared.length === 1 ? declared[0] : undefined;
	if (kind === undefined) {
		throw validationError(
			"plugin.ui.slot_entry_ambiguous",
			`Plugin ui.json slot '${slot}' entry must declare exactly one of action, element, schema or schemaRef`,
			{ slot },
		);
	}

	return { kind, value: contribution[kind] };
}

/** Validates one slot entry and returns its optional `id`, which the caller checks for uniqueness within the slot. */
function validateUiSlotContribution(
	slot: string,
	contribution: unknown,
	pageIds: ReadonlySet<string>,
	dialogIds: ReadonlySet<string>,
): string | undefined {
	if (!isRecord(contribution))
		throw validationError("plugin.ui.entry_not_object", `Plugin ui.json slot '${slot}' entries must be objects`, {
			field: `slots.${slot}`,
		});

	const id = optionalUiId(contribution.id, `ui.slots.${slot}.id`);
	assertLocalizedText(contribution.label, `ui.slots.${slot}.label`);
	if (contribution.icon !== undefined) assertNonEmptyString(contribution.icon, `ui.slots.${slot}.icon`);

	const source = slotSource(contribution, slot);
	switch (source.kind) {
		case "action":
			// The dashboard has no place to show a bare action, but an embedded surface works.
			if (slot === "dashboard-section") {
				throw validationError(
					"plugin.ui.slot_element_required",
					"Plugin ui.json dashboard-section entries must declare a surface instead of an action",
					{ slot },
				);
			}
			validateSlotAction(source.value, `ui.slots.${slot}.action`, pageIds, dialogIds);
			break;
		case "element":
			validateUiSurface(source.value, `ui.slots.${slot}.element`);
			break;
		case "schema":
			validatePluginSchema(source.value, `ui.slots.${slot}.schema`, dialogIds);
			break;
		case "schemaRef":
			assertRelativeString(source.value, `ui.slots.${slot}.schemaRef`);
			break;
		default:
			break;
	}

	assertOptionalType(contribution.priority, "number", `slot '${slot}' priority`);
	assertOptionalType(contribution.adminOnly, "boolean", `slot '${slot}' adminOnly`);
	assertOptionalType(contribution.iconOnly, "boolean", `slot '${slot}' iconOnly`);

	return id;
}

function validateSlotAction(action: unknown, field: string, pageIds: ReadonlySet<string>, dialogIds: ReadonlySet<string>): void {
	if (!isRecord(action) || typeof action.type !== "string")
		throw validationError("plugin.ui.action_type_missing", `Plugin ui.json ${field} must declare a type`, { field });

	switch (action.type) {
		case "page":
			assertNonEmptyString(action.page, `${field}.page`);
			if (!pageIds.has(action.page))
				throw validationError("plugin.ui.page_unknown", `Plugin ui.json ${field} references unknown page '${action.page}'`, {
					page: action.page,
				});

			assertOptionalStringRecord(action.params, `${field}.params`);
			return;
		case "dialog":
			assertNonEmptyString(action.dialog, `${field}.dialog`);
			assertKnownDialog(action.dialog, dialogIds, field);
			assertOptionalStringRecord(action.params, `${field}.params`);
			return;
		case "navigate":
		case "external":
			assertSafeHref(action.href, `${field}.href`);
			return;
		default:
			throw validationError("plugin.ui.action_type_unsupported", `Plugin ui.json ${field} has unsupported type '${action.type}'`, {
				field,
				type: action.type,
			});
	}
}

function validateUiSurface(surface: unknown, field: string): void {
	if (!isRecord(surface)) throw validationError("plugin.ui.field_not_object", `Plugin ui.json ${field} must be an object`, { field });

	assertSurfaceTag(surface.tag, `${field}.tag`);
}

function assertSurfaceTag(tag: unknown, field: string): asserts tag is string {
	if (typeof tag !== "string" || !CUSTOM_ELEMENT_NAME_PATTERN.test(tag)) {
		throw validationError(
			"plugin.ui.element_tag_invalid",
			`Plugin ui.json ${field} must be a valid custom element tag (lowercase, hyphenated)`,
			{ field },
		);
	}
}

/** A page/dialog renders either a custom element (`tag`) or a schema exactly once. */
function validateSurfaceDefinition(surface: Record<string, unknown>, field: string, dialogIds: ReadonlySet<string>): void {
	const declared = (["tag", "schema", "schemaRef"] as const).filter((source) => surface[source] !== undefined);
	const source = declared.length === 1 ? declared[0] : undefined;
	if (source === undefined) {
		throw validationError(
			"plugin.ui.element_source_invalid",
			`Plugin ui.json ${field} must declare exactly one of tag, schema or schemaRef`,
			{ field },
		);
	}

	if (source === "tag") assertSurfaceTag(surface.tag, `${field}.tag`);
	else if (source === "schema") validatePluginSchema(surface.schema, `${field}.schema`, dialogIds);
	else assertRelativeString(surface.schemaRef, `${field}.schemaRef`);
}
