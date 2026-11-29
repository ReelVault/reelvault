import { t } from "elysia";
import { MAX_NEXT_UP_AGE_DAYS } from "@/config/playback-rules.config";

const MaxAgeDaysSchema = t.Integer({ minimum: 0, maximum: MAX_NEXT_UP_AGE_DAYS });

/** Effective Next Up rules of the active profile. */
export const NextUpRulesSchema = t.Object({
	rejectedSeriesIds: t.Array(t.String()),
	maxAgeDays: t.Nullable(MaxAgeDaysSchema),
	rewatchSeriesIds: t.Array(t.String()),
});

export const NextUpMaxAgeBodySchema = t.Object({ maxAgeDays: t.Nullable(MaxAgeDaysSchema) });
export const NextUpMaxAgeResultSchema = t.Object({ maxAgeDays: t.Nullable(MaxAgeDaysSchema) });
export const NextUpRejectionResultSchema = t.Object({ metadataId: t.String(), rejected: t.Boolean() });
export const NextUpRewatchResultSchema = t.Object({ metadataId: t.String(), rewatch: t.Boolean() });
