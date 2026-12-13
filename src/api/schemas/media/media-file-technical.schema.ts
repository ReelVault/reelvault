import {
	MediaFileAudioStreamSchema,
	MediaFileByIdResponseSchema,
	MediaFileListItemSchema,
	MediaFileVideoStreamSchema,
	MediaFileWithRelationSchema,
	PlaybackViewResponseSchema,
	ProjectedResponseSchema,
	SubtitleEntitySchema,
	SubtitleSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

const videoStreamSchema = t.Object({
	...MediaFileVideoStreamSchema.properties,
	colorRange: t.Union([t.String(), t.Null()]),
});

const audioStreamSchema = t.Object({
	...MediaFileAudioStreamSchema.properties,
	isVisualImpaired: t.Optional(t.Boolean()),
});

/** The probed subtitle flags live on the subtitle row, outside the published SDK contract. */
export const SubtitleWithFlagsSchema = t.Object({
	...SubtitleSchema.properties,
	machineTranslated: t.Optional(t.Boolean()),
	foreignPartsOnly: t.Optional(t.Boolean()),
	fps: t.Optional(t.Union([t.Number(), t.Null()])),
});

const subtitleEntityWithFlags = t.Object({
	...SubtitleEntitySchema.properties,
	machineTranslated: t.Optional(t.Boolean()),
	foreignPartsOnly: t.Optional(t.Boolean()),
	fps: t.Optional(t.Union([t.Number(), t.Null()])),
});

const mediaFileWithTechnicalStreams = t.Object({
	...MediaFileWithRelationSchema.properties,
	videoStreams: t.Array(videoStreamSchema),
	audioStreams: t.Array(audioStreamSchema),
	subtitles: t.Array(subtitleEntityWithFlags),
});

/** Media-file reads and playback view own these stream fields before the SDK contract catches up. */
export const MediaFileWithTechnicalStreamsSchema = ProjectedResponseSchema(mediaFileWithTechnicalStreams);

/** The by-id response: the SDK core-plus-includes shape, with streams in their technical form. */
export const MediaFileByIdWithTechnicalStreamsSchema = ProjectedResponseSchema(
	t.Object({
		...MediaFileByIdResponseSchema.properties,
		videoStreams: t.Optional(t.Array(videoStreamSchema)),
		audioStreams: t.Optional(t.Array(audioStreamSchema)),
		subtitles: t.Optional(t.Array(subtitleEntityWithFlags)),
	}),
);

/** The list response: the SDK core-plus-includes row, with streams in their technical form. */
export const MediaFileListItemWithTechnicalStreamsSchema = ProjectedResponseSchema(
	t.Object({
		...MediaFileListItemSchema.properties,
		videoStreams: t.Optional(t.Array(videoStreamSchema)),
		audioStreams: t.Optional(t.Array(audioStreamSchema)),
		subtitles: t.Optional(t.Array(subtitleEntityWithFlags)),
	}),
);

/** The player's initial payload: full file rows plus the server-only subtitle flags. */
export const PlaybackViewWithTechnicalStreamsSchema = t.Object({
	...PlaybackViewResponseSchema.properties,
	mediaFile: mediaFileWithTechnicalStreams,
	subtitles: t.Optional(t.Array(SubtitleWithFlagsSchema)),
});
