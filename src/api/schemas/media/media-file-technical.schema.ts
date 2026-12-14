import {
	MediaFileAudioStreamSchema,
	MediaFileByIdResponseSchema,
	MediaFileListItemSchema,
	MediaFileVideoStreamSchema,
	MediaFileWithRelationSchema,
	PlaybackViewResponseSchema,
	SubtitleEntitySchema,
	SubtitleSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

/** The probed subtitle flags ride the published SDK schemas (`machineTranslated`, `foreignPartsOnly`, `fps` are required there). */
export const SubtitleWithFlagsSchema = SubtitleSchema;

const subtitleEntityWithFlags = SubtitleEntitySchema;

const mediaFileWithTechnicalStreams = t.Object({
	...MediaFileWithRelationSchema.properties,
	videoStreams: t.Array(MediaFileVideoStreamSchema),
	audioStreams: t.Array(MediaFileAudioStreamSchema),
	subtitles: t.Array(subtitleEntityWithFlags),
});

/** Media-file reads and playback view own these stream fields before the SDK contract catches up. */
export const MediaFileWithTechnicalStreamsSchema = mediaFileWithTechnicalStreams;

/** The by-id response: the SDK core-plus-includes shape, with streams in their technical form. */
export const MediaFileByIdWithTechnicalStreamsSchema = t.Object({
	...MediaFileByIdResponseSchema.properties,
	videoStreams: t.Optional(t.Array(MediaFileVideoStreamSchema)),
	audioStreams: t.Optional(t.Array(MediaFileAudioStreamSchema)),
	subtitles: t.Optional(t.Array(subtitleEntityWithFlags)),
});

/** The list response: the SDK core-plus-includes row, with streams in their technical form. */
export const MediaFileListItemWithTechnicalStreamsSchema = t.Object({
	...MediaFileListItemSchema.properties,
	videoStreams: t.Optional(t.Array(MediaFileVideoStreamSchema)),
	audioStreams: t.Optional(t.Array(MediaFileAudioStreamSchema)),
	subtitles: t.Optional(t.Array(subtitleEntityWithFlags)),
});

/** The player's initial payload: full file rows plus the server-only subtitle flags. */
export const PlaybackViewWithTechnicalStreamsSchema = t.Object({
	...PlaybackViewResponseSchema.properties,
	mediaFile: mediaFileWithTechnicalStreams,
	subtitles: t.Optional(t.Array(SubtitleWithFlagsSchema)),
});
