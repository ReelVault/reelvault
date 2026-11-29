import { PlaybackDiagnosticsSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

/** The source's color range is a server-side field, outside the published diagnostics contract. */
export const PlaybackDiagnosticsWithColorRangeSchema = t.Object({
	...PlaybackDiagnosticsSchema.properties,
	source: t.Object({
		...PlaybackDiagnosticsSchema.properties.source.properties,
		colorRange: t.Union([t.String(), t.Null()]),
	}),
});
