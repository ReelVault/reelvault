import { afterEach, describe, expect, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";

import { decideSegment, decideSegments, resolveSegmentModes } from "./segment-decision.resolver";

describe("per-segment-type modes", () => {
	afterEach(() => systemSettingsStore.clearRuntimeValues());

	test("auto skips the segment without offering it", () => {
		systemSettingsStore.setRuntimeValue("markers.segmentMode.intro", "auto");

		expect(decideSegment("intro", resolveSegmentModes())).toEqual({ mode: "auto", autoSkip: true, offer: false });
	});

	test("ask offers the segment without skipping it", () => {
		systemSettingsStore.setRuntimeValue("markers.segmentMode.credits", "ask");

		expect(decideSegment("credits", resolveSegmentModes())).toEqual({ mode: "ask", autoSkip: false, offer: true });
	});

	test("never hides the segment and does not skip it", () => {
		systemSettingsStore.setRuntimeValue("markers.segmentMode.recap", "never");

		expect(decideSegment("recap", resolveSegmentModes())).toEqual({ mode: "never", autoSkip: false, offer: false });
	});

	test("an unknown segment type is refused", () => {
		let caught: unknown;
		try {
			decideSegment("outro", resolveSegmentModes());
		} catch (error) {
			caught = error;
		}

		expect(caught).toMatchObject({ category: "validation", code: "stream.segment_type_invalid" });
	});

	test("unset modes keep the profile's autoSkip preferences and offer other kinds", () => {
		expect(resolveSegmentModes({ autoSkipIntro: true, autoSkipCredits: false, autoSkipRecap: false })).toEqual({
			intro: "auto",
			credits: "ask",
			recap: "ask",
			preview: "ask",
			chapter: "ask",
			highlight: "ask",
		});
	});

	test("a user-requested skip stays forced under the never mode", () => {
		systemSettingsStore.setRuntimeValue("markers.segmentMode.intro", "never");

		expect(decideSegment("intro", resolveSegmentModes(), { forced: true })).toEqual({ mode: "never", autoSkip: true, offer: false });
	});

	test("the payload carries each marker's decision and the resolved modes", () => {
		systemSettingsStore.setRuntimeValue("markers.segmentMode.credits", "ask");

		const payload = decideSegments(
			[
				{ id: "marker-intro", type: "intro" },
				{ id: "marker-credits", type: "credits" },
			],
			{ autoSkipIntro: true },
		);

		expect(payload.modes).toEqual({ intro: "auto", credits: "ask", recap: "ask", preview: "ask", chapter: "ask", highlight: "ask" });
		expect(payload.segments).toEqual([
			{ markerId: "marker-intro", type: "intro", mode: "auto", autoSkip: true, offer: false },
			{ markerId: "marker-credits", type: "credits", mode: "ask", autoSkip: false, offer: true },
		]);
	});
});
