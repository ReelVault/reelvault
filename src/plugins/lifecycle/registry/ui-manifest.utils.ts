import type { PluginConfig, PluginUiManifest } from "@reelvault/sdk/plugin";

import { filterUiManifest } from "@/plugins/lifecycle/plugin-ui-contributions.utils";

/** Pure UI-manifest helpers: role filtering and custom-element tag collection. */

/**
 * Drops admin-only surfaces from a manifest for non-admin callers, together
 * with the tabs and slot actions that reference them. Keeping this in one place
 * guarantees the host never receives a contribution pointing at a hidden page.
 */
export function filterUiManifestForRole(manifest: PluginUiManifest): PluginUiManifest {
	return filterUiManifest(manifest, {
		keepPage: (page) => !page.adminOnly,
		keepDialog: (dialog) => !dialog.adminOnly,
		keepTab: (tab) => !tab.adminOnly,
		keepSlot: (contribution) => !contribution.adminOnly,
	});
}

/**
 * Every custom element tag a plugin UI manifest registers, computed once per
 * manifest object: a UI manifest is immutable once the registry holds it, and
 * conflict checks run it against every loaded plugin.
 */
const tagsByManifest = new WeakMap<PluginUiManifest, ReadonlySet<string>>();

export function collectUiManifestTags(manifest: PluginUiManifest): ReadonlySet<string> {
	const cached = tagsByManifest.get(manifest);
	if (cached) return cached;

	const tags = new Set<string>();
	for (const page of manifest.pages ?? []) {
		if (page.tag) tags.add(page.tag);
	}

	for (const dialog of manifest.dialogs ?? []) {
		if (dialog.tag) tags.add(dialog.tag);
	}

	for (const contributions of Object.values(manifest.slots ?? {})) {
		for (const contribution of contributions) {
			if (contribution.element?.tag) tags.add(contribution.element.tag);
		}
	}

	tagsByManifest.set(manifest, tags);

	return tags;
}

/** Keeps the seasonal events whose yearly `from`–`to` range (server time) covers `today`. */
export function filterRunningSeasonalEvents(manifest: PluginUiManifest, today: Date): PluginUiManifest {
	if (!manifest.seasonalEvents) return manifest;

	const day = `${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;

	return filterUiManifest(manifest, {
		keepSeasonalEvent: ({ from, to }) => {
			// A range that starts later than it ends wraps over New Year.
			if (from > to) return day >= from || day <= to;

			return day >= from && day <= to;
		},
	});
}

/**
 * A plugin can point `seasonalEventOverrideField` at a string config field: `auto` keeps each event's yearly range,
 * `none` hides every event, and any other value offers only the event with that id every day, so an administrator
 * can preview a look outside its dates.
 */
export function applySeasonalEventOverrides(manifest: PluginUiManifest, config: PluginConfig): PluginUiManifest {
	if (!manifest.seasonalEvents || manifest.seasonalEventOverrideField === undefined) return manifest;

	const override = config[manifest.seasonalEventOverrideField];
	if (typeof override !== "string" || override === "auto") return manifest;
	if (override === "none") return { ...manifest, seasonalEvents: [] };

	return {
		...manifest,
		seasonalEvents: manifest.seasonalEvents
			.filter((event) => event.id === override)
			.map((event) => ({ ...event, from: "01-01", to: "12-31" })),
	};
}

/** Drops decorations whose `setting` is not switched on in the plugin's parsed configuration. */
export function filterDecorationsBySettings(manifest: PluginUiManifest, config: PluginConfig): PluginUiManifest {
	if (!manifest.seasonalEvents) return manifest;

	return {
		...manifest,
		seasonalEvents: manifest.seasonalEvents.map((event) => ({
			...event,
			decorations: event.decorations.filter(({ setting }) => setting === undefined || config[setting] === true),
		})),
	};
}
