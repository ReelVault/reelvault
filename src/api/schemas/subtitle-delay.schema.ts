import { t } from "elysia";
import { MAX_SUBTITLE_DELAY_MS } from "@/config/playback-rules.config";

export const SubtitleDelayMsSchema = t.Integer({ minimum: -MAX_SUBTITLE_DELAY_MS, maximum: MAX_SUBTITLE_DELAY_MS });

export const SubtitleDelayBodySchema = t.Object({ delayMs: SubtitleDelayMsSchema });

export const MediaSubtitleDelayResponseSchema = t.Object({
	mediaFileId: t.String(),
	subtitleDelayMs: SubtitleDelayMsSchema,
});

export const SeriesSubtitleDelayResponseSchema = t.Object({
	metadataId: t.String(),
	subtitleDelayMs: SubtitleDelayMsSchema,
});

/** Added to playback view and session responses so the player can apply the saved shift. */
export const SubtitleDelayFieldSchema = t.Object({ subtitleDelayMs: SubtitleDelayMsSchema });
