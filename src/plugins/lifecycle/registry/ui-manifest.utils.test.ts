import { describe, expect, test } from "bun:test";

import type { PluginUiManifest } from "@reelvault/sdk/plugin";

import {
	applySeasonalEventOverrides,
	collectUiManifestTags,
	filterDecorationsBySettings,
	filterRunningSeasonalEvents,
} from "./ui-manifest.utils";

const manifest: PluginUiManifest = {
	name: "Seasons",
	version: "1.0.0",
	seasonalEvents: [
		{ id: "christmas", name: "Christmas", from: "12-01", to: "12-26", decorations: [] },
		{ id: "new-year", name: "New Year", from: "12-27", to: "01-02", decorations: [] },
	],
};

const runningOn = (year: number, month: number, day: number): string[] =>
	(filterRunningSeasonalEvents(manifest, new Date(year, month - 1, day)).seasonalEvents ?? []).map((event) => event.id);

describe("collectUiManifestTags", () => {
	test("collects a manifest's custom element tags once and reuses the result for the same manifest", () => {
		let reads = 0;
		const counted = {
			name: "Counted",
			version: "1.0.0",
			get pages(): PluginUiManifest["pages"] {
				reads += 1;
				return [{ id: "home", path: "home", name: "Home", tag: "rv-home", nav: "user" }];
			},
			get dialogs(): PluginUiManifest["dialogs"] {
				reads += 1;
				return [{ id: "settings", title: "Settings", tag: "rv-settings-dialog" }];
			},
			get slots(): PluginUiManifest["slots"] {
				reads += 1;
				return { "player-footer": [{ label: "Stats", element: { tag: "rv-stats" } }] };
			},
		} satisfies PluginUiManifest;

		const first = collectUiManifestTags(counted);
		const second = collectUiManifestTags(counted);

		expect([...first]).toEqual(["rv-home", "rv-settings-dialog", "rv-stats"]);
		expect(second).toBe(first);
		expect(reads).toBe(3);
	});
});

describe("filterRunningSeasonalEvents", () => {
	test("includes both the first and the last day of an event", () => {
		expect(runningOn(2026, 12, 1)).toEqual(["christmas"]);
		expect(runningOn(2026, 12, 26)).toEqual(["christmas"]);
		expect(runningOn(2026, 11, 30)).toEqual([]);
	});

	test("keeps an event that runs over New Year on both sides of it", () => {
		expect(runningOn(2026, 12, 31)).toEqual(["new-year"]);
		expect(runningOn(2027, 1, 2)).toEqual(["new-year"]);
		expect(runningOn(2027, 1, 3)).toEqual([]);
	});
});

describe("filterDecorationsBySettings", () => {
	const hat = { kind: "image", anchor: "logo", asset: "./hat.svg", placement: "top", width: 8, height: 8 } as const;
	const snow = { kind: "particles", anchor: "page", asset: "./flake.svg", count: 5, size: 8, setting: "snow" } as const;
	const gated: PluginUiManifest = {
		...manifest,
		seasonalEvents: [{ id: "christmas", name: "Christmas", from: "12-01", to: "12-26", decorations: [hat, snow] }],
	};

	const assets = (config: Record<string, unknown>): string[] =>
		(filterDecorationsBySettings(gated, config).seasonalEvents ?? []).flatMap((event) => event.decorations.map((item) => item.asset));

	test("offers a gated decoration only while its setting is on", () => {
		expect(assets({ snow: false })).toEqual(["./hat.svg"]);
		expect(assets({})).toEqual(["./hat.svg"]);
		expect(assets({ snow: true })).toEqual(["./hat.svg", "./flake.svg"]);
	});
});

describe("applySeasonalEventOverrides", () => {
	const overridable: PluginUiManifest = {
		...manifest,
		seasonalEventOverrideField: "eventOverride",
		seasonalEvents: [
			{ id: "christmas", name: "Christmas", from: "12-01", to: "12-26", decorations: [] },
			{ id: "halloween", name: "Halloween", from: "10-01", to: "11-01", decorations: [] },
		],
	};

	const runningIn = (config: Record<string, unknown>, year: number, month: number, day: number): string[] =>
		(
			filterRunningSeasonalEvents(applySeasonalEventOverrides(overridable, config), new Date(year, month - 1, day)).seasonalEvents ?? []
		).map((event) => event.id);

	test("offers only the chosen event every day while the override setting names it", () => {
		expect(runningIn({ eventOverride: "halloween" }, 2026, 7, 15)).toEqual(["halloween"]);
		expect(runningIn({ eventOverride: "halloween" }, 2026, 12, 20)).toEqual(["halloween"]);
		expect(runningIn({ eventOverride: "christmas" }, 2026, 4, 15)).toEqual(["christmas"]);
	});

	test("follows the date ranges for auto and hides every event for none", () => {
		expect(runningIn({ eventOverride: "auto" }, 2026, 10, 31)).toEqual(["halloween"]);
		expect(runningIn({}, 2026, 10, 31)).toEqual(["halloween"]);
		expect(runningIn({ eventOverride: "none" }, 2026, 10, 31)).toEqual([]);
		expect(runningIn({ eventOverride: "missing" }, 2026, 10, 31)).toEqual([]);
	});
});
