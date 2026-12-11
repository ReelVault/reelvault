import { PlaybackDiagnosticsSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { AudioFilterReasonSchema, HdrStatusSchema } from "./playback-session.schema";

const SessionSchema = PlaybackDiagnosticsSchema.properties.session.anyOf[0];

/** Server-side fields outside the published diagnostics contract: color range and negotiated HDR status. */
export const PlaybackDiagnosticsWithColorRangeSchema = t.Object({
	...PlaybackDiagnosticsSchema.properties,
	source: t.Object({
		...PlaybackDiagnosticsSchema.properties.source.properties,
		colorRange: t.Union([t.String(), t.Null()]),
	}),
	session: t.Union([
		t.Object({
			...SessionSchema.properties,
			hdrStatus: HdrStatusSchema,
			audioFilters: t.String(),
			audioFilterReason: AudioFilterReasonSchema,
		}),
		t.Null(),
	]),
});
