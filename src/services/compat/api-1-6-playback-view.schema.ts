import { type Static, Type } from "@sinclair/typebox";

import {
	Api16CodedResourceActionsSchema,
	Api16EpisodeWithRelationsSchema,
	Api16MediaFileSchema,
	Api16MetadataSchema,
	Api16PlaybackProgressItemSchema,
	Api16SmartPlaySuggestionSchema,
} from "./api-1-6-details.schema";

/**
 * The frozen 1.6 playback-view contract (`GET /playback-sessions/view/:mediaFileId`).
 * These schemas deliberately copy the 1.6 wire shapes locally instead of
 * deriving them from `@reelvault/sdk/common`: the route is no longer part of the
 * current contract, while a 1.6 client keeps reading the same fields. Shared
 * 1.6 wire shapes come from the frozen details schema so the two compat
 * surfaces cannot drift. This module is internal to the server compat layer.
 */

const WireTimestamp = Type.String();
const NullableString = Type.Union([Type.String(), Type.Null()]);
const NullableInteger = Type.Union([Type.Integer(), Type.Null()]);

const Api16LibraryTypeSchema = Type.Union([Type.Literal("movies"), Type.Literal("tv_shows"), Type.Literal("local_videos")]);

/**
 * The 1.6 nested library relation: the public core a viewer may read. The
 * administrator configuration (scan, storage and provider policy) is not part
 * of it, so `additionalProperties: false` makes a leak fail the schema check.
 */
const Api16MediaFileLibrarySchema = Type.Object(
	{
		id: Type.String(),
		name: Type.String(),
		type: Api16LibraryTypeSchema,
		sortOrder: Type.Integer(),
		imageId: NullableString,
		icon: NullableString,
		createdAt: WireTimestamp,
		updatedAt: WireTimestamp,
	},
	{ additionalProperties: false },
);

const Api16MediaFileVideoStreamSchema = Type.Object({
	mediaFileId: Type.String(),
	index: Type.Integer({ minimum: 0 }),
	codecName: Type.String(),
	codecLongName: NullableString,
	profile: NullableString,
	width: Type.Integer({ minimum: 1 }),
	height: Type.Integer({ minimum: 1 }),
	pixelFormat: NullableString,
	colorTransfer: NullableString,
	colorPrimaries: NullableString,
	colorSpace: NullableString,
	colorRange: NullableString,
	doviProfile: NullableInteger,
	frameRate: NullableString,
	bitRate: NullableInteger,
	language: NullableString,
	title: NullableString,
	isDefault: Type.Boolean(),
	isForced: Type.Boolean(),
});

const Api16MediaFileAudioStreamSchema = Type.Object({
	mediaFileId: Type.String(),
	index: Type.Integer({ minimum: 0 }),
	codecName: Type.String(),
	codecLongName: NullableString,
	channels: Type.Integer({ minimum: 1 }),
	channelLayout: NullableString,
	sampleRate: NullableInteger,
	bitRate: NullableInteger,
	language: NullableString,
	title: NullableString,
	isDefault: Type.Boolean(),
	isForced: Type.Boolean(),
	isCommentary: Type.Boolean(),
	isVisualImpaired: Type.Boolean(),
});

const api16SubtitleFlagProperties = {
	isDefault: Type.Boolean(),
	isForced: Type.Boolean(),
	isHearingImpaired: Type.Boolean(),
	machineTranslated: Type.Boolean(),
	foreignPartsOnly: Type.Boolean(),
	fps: Type.Union([Type.Number(), Type.Null()]),
};

const api16SubtitleCoreProperties = {
	id: Type.String(),
	mediaFileId: Type.String(),
	language: Type.String(),
	label: NullableString,
	format: Type.String(),
	type: Type.Union([Type.Literal("embedded"), Type.Literal("external")]),
	streamIndex: NullableInteger,
};

const api16SubtitleTailProperties = {
	...api16SubtitleFlagProperties,
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
};

const Api16SubtitleEntitySchema = Type.Object({
	...api16SubtitleCoreProperties,
	...api16SubtitleTailProperties,
});

const Api16SubtitleSchema = Type.Object({
	...api16SubtitleCoreProperties,
	contentUrl: Type.Optional(Type.String()),
	extractable: Type.Optional(Type.Boolean()),
	...api16SubtitleTailProperties,
});

const Api16PlaybackViewMediaFileSchema = Type.Composite([
	Api16MediaFileSchema,
	Type.Object({
		videoStreams: Type.Array(Api16MediaFileVideoStreamSchema),
		audioStreams: Type.Array(Api16MediaFileAudioStreamSchema),
		subtitles: Type.Array(Api16SubtitleEntitySchema),
		audioStreamCount: Type.Optional(Type.Integer({ minimum: 0 })),
		subtitleCount: Type.Optional(Type.Integer({ minimum: 0 })),
		library: Api16MediaFileLibrarySchema,
		actions: Type.Optional(Api16CodedResourceActionsSchema),
	}),
]);

const Api16MediaMarkerSchema = Type.Object({
	id: Type.String(),
	mediaFileId: Type.String(),
	type: Type.Union([
		Type.Literal("intro"),
		Type.Literal("credits"),
		Type.Literal("recap"),
		Type.Literal("chapter"),
		Type.Literal("highlight"),
	]),
	startSeconds: Type.Number({ minimum: 0 }),
	endSeconds: Type.Number({ minimum: 0 }),
	label: NullableString,
	source: Type.Union([Type.Literal("automatic"), Type.Literal("manual"), Type.Literal("plugin")]),
	pluginId: NullableString,
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
});

const Api16MediaChapterSchema = Type.Object({
	id: Type.String(),
	title: NullableString,
	startSeconds: Type.Number({ minimum: 0 }),
	endSeconds: Type.Number({ minimum: 0 }),
	index: Type.Integer({ minimum: 0 }),
});

const Api16MediaChapterListSchema = Type.Array(Api16MediaChapterSchema, { maxItems: 500 });

const Api16SubtitleDelayMsSchema = Type.Integer({ minimum: -10_000, maximum: 10_000 });

const Api16SegmentTypeSchema = Type.Union([
	Type.Literal("intro"),
	Type.Literal("credits"),
	Type.Literal("recap"),
	Type.Literal("preview"),
	Type.Literal("chapter"),
	Type.Literal("highlight"),
]);

const Api16SegmentModeSchema = Type.Union([Type.Literal("auto"), Type.Literal("ask"), Type.Literal("never")]);

const Api16SegmentModesSchema = Type.Object({
	intro: Api16SegmentModeSchema,
	credits: Api16SegmentModeSchema,
	recap: Api16SegmentModeSchema,
	preview: Api16SegmentModeSchema,
	chapter: Api16SegmentModeSchema,
	highlight: Api16SegmentModeSchema,
});

const Api16SegmentDecisionSchema = Type.Object({
	markerId: Type.String(),
	type: Api16SegmentTypeSchema,
	mode: Api16SegmentModeSchema,
	autoSkip: Type.Boolean(),
	offer: Type.Boolean(),
});

const Api16PlaybackViewEffectivePreferencesSchema = Type.Object({
	maxStreamingBitrateKbps: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
	hdrMode: Type.Union([Type.Literal("auto"), Type.Literal("toneMapToSdr")]),
});

export const Api16PlaybackViewResponseSchema = Type.Object(
	{
		mediaFile: Api16PlaybackViewMediaFileSchema,
		metadata: Api16MetadataSchema,
		episode: Type.Optional(Type.Union([Api16EpisodeWithRelationsSchema, Type.Null()])),
		markers: Type.Optional(Type.Array(Api16MediaMarkerSchema)),
		subtitles: Type.Optional(Type.Array(Api16SubtitleSchema)),
		progress: Type.Optional(Type.Union([Api16PlaybackProgressItemSchema, Type.Null()])),
		nextEpisode: Type.Optional(Type.Union([Api16SmartPlaySuggestionSchema, Type.Null()])),
		effectivePreferences: Api16PlaybackViewEffectivePreferencesSchema,
		actions: Type.Optional(Api16CodedResourceActionsSchema),
		chapters: Type.Optional(Api16MediaChapterListSchema),
		subtitleDelayMs: Type.Optional(Api16SubtitleDelayMsSchema),
		segments: Type.Optional(Type.Array(Api16SegmentDecisionSchema)),
		segmentModes: Type.Optional(Api16SegmentModesSchema),
	},
	{ $id: "Api16PlaybackViewResponse" },
);

export type Api16PlaybackViewResponse = Static<typeof Api16PlaybackViewResponseSchema>;

/** The opt-in sections of the frozen 1.6 playback view; everything else is core. */
export const API_1_6_PLAYBACK_VIEW_SECTIONS = [
	"episode",
	"markers",
	"subtitles",
	"progress",
	"nextEpisode",
	"actions",
	"chapters",
	"subtitleDelayMs",
	"segments",
	"segmentModes",
] as const;

export type Api16PlaybackViewSection = (typeof API_1_6_PLAYBACK_VIEW_SECTIONS)[number];

/** Query of `GET /playback-sessions/view/:mediaFileId` in the frozen 1.6 contract. */
export interface Api16PlaybackViewQuery {
	include?: Api16PlaybackViewSection[] | undefined;
}
