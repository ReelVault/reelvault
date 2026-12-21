import { describe, expect, test } from "bun:test";

import { validateSeasonalEvent, validateSeasonalEventFields } from "./seasonal-events.validator";

const image = { kind: "image", anchor: "logo", asset: "./assets/christmas/hat.svg", placement: "top-start", width: 40, height: 30 };
const event = { id: "christmas", name: "Christmas", from: "12-01", to: "12-26", decorations: [image] };

const rejected = { category: "validation", code: "plugin.ui.field_invalid" };

describe("validateSeasonalEvent", () => {
	test("refuses an asset outside the package or of a type that can run code", () => {
		for (const asset of ["./../secret.svg", "https://example.com/a.png", "./assets/a.js", "./config.json"]) {
			expect(() => {
				validateSeasonalEvent({ ...event, decorations: [{ ...image, asset }] }, "event");
			}).toThrow(expect.objectContaining(rejected));
		}
	});

	test("refuses particles anywhere but the page", () => {
		const particles = { kind: "particles", anchor: "card", asset: "./a.svg", count: 10, size: 8 };

		expect(() => {
			validateSeasonalEvent({ ...event, decorations: [particles] }, "event");
		}).toThrow(expect.objectContaining(rejected));
	});

	test("refuses a day that is not written as MM-DD", () => {
		expect(() => {
			validateSeasonalEvent({ ...event, from: "1-12" }, "event");
		}).toThrow(expect.objectContaining(rejected));
	});

	test("refuses an override field that is not a UI id", () => {
		for (const [overrideField, code] of [
			["", "plugin.ui.field_not_string"],
			["event override", "plugin.ui.characters_unsupported"],
		] as const) {
			expect(() => {
				validateSeasonalEventFields([], [], overrideField);
			}).toThrow(expect.objectContaining({ category: "validation", code }));
		}
	});
});
