import { t } from "elysia";
import { SEGMENT_TYPES } from "@/config/definitions/markers.definitions";

const SegmentModeSchema = t.Union([t.Literal("auto"), t.Literal("ask"), t.Literal("never")]);

export const SegmentModesSchema = t.Object({
	intro: SegmentModeSchema,
	credits: SegmentModeSchema,
	recap: SegmentModeSchema,
	preview: SegmentModeSchema,
	chapter: SegmentModeSchema,
	highlight: SegmentModeSchema,
});

export const SegmentDecisionSchema = t.Object({
	markerId: t.String(),
	type: t.Union(SEGMENT_TYPES.map((type) => t.Literal(type))),
	mode: SegmentModeSchema,
	autoSkip: t.Boolean(),
	offer: t.Boolean(),
});

/** Local additions to the SDK playback-view/session contracts — the SDK is not changed here. */
export const SegmentDecisionViewSchema = t.Object({
	segments: t.Array(SegmentDecisionSchema),
	segmentModes: SegmentModesSchema,
});

export const SessionSegmentModesSchema = t.Object({ segmentModes: SegmentModesSchema });
