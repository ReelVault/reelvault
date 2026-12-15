import { type Static, Type } from "@sinclair/typebox";

/**
 * The frozen 1.6 details-view contract (`GET /metadata/:id/details-view`).
 * These schemas deliberately copy the 1.6 wire shapes locally instead of
 * deriving them from `@reelvault/sdk/common` (or the SDK's compat entry):
 * the current contract may grow with 1.7 while a 1.6 client keeps reading the
 * same fields. This module is internal to the server compat layer.
 */

const WireTimestamp = Type.String();
const NullableString = Type.Union([Type.String(), Type.Null()]);
const NullableNumber = Type.Union([Type.Number(), Type.Null()]);
const NullableInteger = Type.Union([Type.Integer(), Type.Null()]);

const Api16CollectionSchema = Type.Object({
	id: Type.String(),
	stableKey: Type.String(),
	name: Type.String(),
	sortMode: Type.Union([
		Type.Literal("release_date"),
		Type.Literal("manual"),
		Type.Literal("alphabetical"),
		Type.Literal("recently_added"),
	]),
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
});

const Api16CompanySchema = Type.Object({
	id: Type.String(),
	stableKey: Type.String(),
	imageId: NullableString,
	name: Type.String(),
	originalName: NullableString,
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
});

const Api16NamedEntitySchema = Type.Object({
	id: Type.String(),
	stableKey: Type.String(),
	name: Type.String(),
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
});

const Api16PersonSchema = Type.Object({
	id: Type.String(),
	stableKey: Type.String(),
	imageId: NullableString,
	name: Type.String(),
	biography: NullableString,
	gender: Type.Union([Type.Literal("male"), Type.Literal("female"), Type.Literal("other"), Type.Null()]),
	birthday: NullableString,
	knownCredits: NullableInteger,
	popularity: Type.Number(),
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
});

const Api16ImageSchema = Type.Object({
	id: Type.String(),
	contentType: Type.String(),
	width: NullableInteger,
	height: NullableInteger,
	fileSize: NullableInteger,
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
});

const Api16ProviderSchema = Type.Object({
	id: Type.String(),
	stableKey: Type.String(),
	name: Type.String(),
	entityType: Type.Union([
		Type.Literal("movie"),
		Type.Literal("tv_show"),
		Type.Literal("collection"),
		Type.Literal("company"),
		Type.Literal("genre"),
		Type.Literal("keyword"),
		Type.Literal("person"),
		Type.Literal("season"),
		Type.Literal("episode"),
	]),
	externalId: Type.String(),
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
});

const Api16MetadataRatingSchema = Type.Object({
	metadataId: Type.String(),
	source: Type.String(),
	label: NullableString,
	value: Type.Number(),
	votes: Type.Integer(),
	maxValue: Type.Integer(),
	url: NullableString,
});

export const Api16MetadataSchema = Type.Object({
	id: Type.String(),
	title: Type.String(),
	originalTitle: NullableString,
	overview: NullableString,
	tagline: NullableString,
	type: Type.Union([Type.Literal("movie"), Type.Literal("tv_show")]),
	status: NullableString,
	contentRating: NullableString,
	releaseDate: Type.String(),
	runtimeSeconds: NullableInteger,
	originCountry: NullableString,
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
});

const Api16MetadataWithRelationSchema = Type.Composite([
	Api16MetadataSchema,
	Type.Object({
		collections: Type.Array(Api16CollectionSchema),
		companies: Type.Array(Api16CompanySchema),
		genres: Type.Array(Api16NamedEntitySchema),
		keywords: Type.Array(Api16NamedEntitySchema),
		cast: Type.Array(
			Type.Object({
				role: Type.String(),
				character: NullableString,
				sortOrder: Type.Integer(),
				data: Type.Union([Api16PersonSchema, Type.Null()]),
			}),
		),
		crew: Type.Array(
			Type.Object({
				job: Type.String(),
				department: Type.String(),
				data: Type.Union([Api16PersonSchema, Type.Null()]),
			}),
		),
		images: Type.Array(
			Type.Object({
				imageType: Type.String(),
				data: Type.Union([Api16ImageSchema, Type.Null()]),
			}),
		),
		rating: Type.Object({
			avgScore: Type.Number(),
			scores: Type.Array(Api16MetadataRatingSchema),
		}),
		providers: Type.Array(Api16ProviderSchema),
		lockedFields: Type.Array(Type.String()),
	}),
]);
export type Api16MetadataWithRelation = Static<typeof Api16MetadataWithRelationSchema>;

export const Api16MediaFileSchema = Type.Object({
	id: Type.String(),
	libraryId: Type.String(),
	metadataId: Type.String(),
	movieId: NullableString,
	episodeId: NullableString,
	fileName: Type.String(),
	formatName: NullableString,
	duration: NullableInteger,
	size: NullableInteger,
	sourceMtimeMs: NullableInteger,
	bitRate: NullableInteger,
	source: NullableString,
	edition: NullableString,
	qualityTag: NullableString,
	isDefault: Type.Boolean(),
	isEnabled: Type.Boolean(),
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
});
export type Api16MediaFile = Static<typeof Api16MediaFileSchema>;

export const Api16EpisodeWithRelationsSchema = Type.Object({
	id: Type.String(),
	stableKey: Type.String(),
	seasonId: Type.String(),
	imageId: NullableString,
	episodeType: Type.Union([Type.Literal("regular"), Type.Literal("special")]),
	episodeNumber: Type.Integer(),
	absoluteNumber: NullableInteger,
	title: NullableString,
	overview: NullableString,
	airDate: NullableString,
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
	mediaFiles: Type.Array(Api16MediaFileSchema),
});

const Api16SeasonWithEpisodesSchema = Type.Object({
	id: Type.String(),
	stableKey: Type.String(),
	metadataId: Type.String(),
	imageId: NullableString,
	seasonNumber: Type.Integer(),
	name: NullableString,
	overview: NullableString,
	airDate: NullableString,
	status: NullableString,
	createdAt: WireTimestamp,
	updatedAt: WireTimestamp,
	episodes: Type.Array(Api16EpisodeWithRelationsSchema),
});
export type Api16SeasonWithEpisodes = Static<typeof Api16SeasonWithEpisodesSchema>;

export const Api16PlaybackProgressItemSchema = Type.Object({
	mediaFileId: Type.String(),
	position: Type.Number(),
	duration: Type.Number(),
	completed: Type.Boolean(),
	audioStreamIndex: Type.Optional(Type.Union([Type.Integer(), Type.Null(), Type.Undefined()])),
	subtitleId: Type.Optional(Type.Union([Type.String(), Type.Null(), Type.Undefined()])),
	updatedAt: WireTimestamp,
});

const Api16PlaybackItemStatusSchema = Type.Object({
	status: Type.Union([Type.Literal("unwatched"), Type.Literal("in_progress"), Type.Literal("watched")]),
	progress: Type.Union([Api16PlaybackProgressItemSchema, Type.Null()]),
});

const Api16MetadataPlaybackProgressSchema = Type.Object({
	status: Type.Union([Type.Literal("unwatched"), Type.Literal("in_progress"), Type.Literal("watched")]),
	progress: Type.Union([Api16PlaybackProgressItemSchema, Type.Null()]),
	fileProgress: Type.Record(Type.String(), Api16PlaybackItemStatusSchema),
	completedEpisodes: Type.Integer(),
	totalEpisodes: Type.Integer(),
	episodes: Type.Record(Type.String(), Api16PlaybackItemStatusSchema),
});
export type Api16MetadataPlaybackProgress = Static<typeof Api16MetadataPlaybackProgressSchema>;

export const Api16SmartPlaySuggestionSchema = Type.Object({
	type: Type.Union([Type.Literal("continue"), Type.Literal("next_episode"), Type.Literal("new")]),
	mediaFileId: Type.String(),
	audioStreamIndex: Type.Optional(Type.Union([Type.Integer(), Type.Null(), Type.Undefined()])),
	subtitleId: Type.Optional(Type.Union([Type.String(), Type.Null(), Type.Undefined()])),
	seasonNumber: Type.Optional(Type.Union([Type.Number(), Type.Undefined()])),
	episodeNumber: Type.Optional(Type.Union([Type.Number(), Type.Undefined()])),
	episodeTitle: Type.Optional(Type.Union([Type.String(), Type.Undefined()])),
	seriesTitle: Type.Optional(Type.Union([Type.String(), Type.Undefined()])),
	year: Type.Optional(Type.Union([Type.Number(), Type.Undefined()])),
});
export type Api16SmartPlaySuggestion = Static<typeof Api16SmartPlaySuggestionSchema>;

const Api16ActionParamsSchema = Type.Record(Type.String(), Type.Union([Type.String(), Type.Number()]));

const Api16CodedActionDecisionSchema = Type.Union([
	Type.Object({ allowed: Type.Literal(true) }),
	Type.Object({
		allowed: Type.Literal(false),
		code: Type.String(),
		params: Type.Optional(Api16ActionParamsSchema),
	}),
]);

const Api16ActionDecisionSchema = Type.Union([
	Type.Object({ allowed: Type.Literal(true) }),
	Type.Object({
		allowed: Type.Literal(false),
		reason: Type.String(),
		params: Type.Optional(Api16ActionParamsSchema),
	}),
]);
export type Api16ActionDecision = Static<typeof Api16ActionDecisionSchema>;

export const Api16CodedResourceActionsSchema = Type.Object({
	play: Type.Optional(Api16CodedActionDecisionSchema),
	download: Type.Optional(Api16CodedActionDecisionSchema),
	edit: Type.Optional(Api16CodedActionDecisionSchema),
	delete: Type.Optional(Api16CodedActionDecisionSchema),
	refresh: Type.Optional(Api16CodedActionDecisionSchema),
	identify: Type.Optional(Api16CodedActionDecisionSchema),
	manage: Type.Optional(Api16CodedActionDecisionSchema),
	install: Type.Optional(Api16CodedActionDecisionSchema),
	cancel: Type.Optional(Api16CodedActionDecisionSchema),
	rollback: Type.Optional(Api16CodedActionDecisionSchema),
});
export type Api16CodedResourceActions = Static<typeof Api16CodedResourceActionsSchema>;

const Api16ResourceActionsSchema = Type.Object({
	play: Type.Optional(Api16ActionDecisionSchema),
	download: Type.Optional(Api16ActionDecisionSchema),
	edit: Type.Optional(Api16ActionDecisionSchema),
	delete: Type.Optional(Api16ActionDecisionSchema),
	refresh: Type.Optional(Api16ActionDecisionSchema),
	identify: Type.Optional(Api16ActionDecisionSchema),
	manage: Type.Optional(Api16ActionDecisionSchema),
	install: Type.Optional(Api16ActionDecisionSchema),
	cancel: Type.Optional(Api16ActionDecisionSchema),
	rollback: Type.Optional(Api16ActionDecisionSchema),
});
export type Api16ResourceActions = Static<typeof Api16ResourceActionsSchema>;

const detailsUserStateFields = {
	rating: NullableNumber,
	isWatched: Type.Boolean(),
	progress: Type.Union([Api16MetadataPlaybackProgressSchema, Type.Null()]),
};

const Api16DetailsViewReadUserStateSchema = Type.Object({
	inDefaultList: Type.Boolean(),
	...detailsUserStateFields,
});
export type Api16DetailsViewReadUserState = Static<typeof Api16DetailsViewReadUserStateSchema>;

const Api16DetailsViewUserStateSchema = Type.Object({
	inWatchlist: Type.Boolean(),
	...detailsUserStateFields,
});
export type Api16DetailsViewUserState = Static<typeof Api16DetailsViewUserStateSchema>;

const Api16CollectionWithRelationsSchema = Type.Composite([
	Api16CollectionSchema,
	Type.Object({
		providers: Type.Array(Api16ProviderSchema),
		metadataCount: Type.Number(),
		posterImages: Type.Array(Type.Object({ imageId: Type.String(), updatedAt: WireTimestamp })),
	}),
]);
export type Api16CollectionWithRelations = Static<typeof Api16CollectionWithRelationsSchema>;

/**
 * The 1.6 details-view answer as the compat route serializes it. Sections
 * named in `include` are present; the others are omitted, so every section
 * besides `metadata` and `specialsCount` is optional.
 */
export const Api16DetailsViewResponseSchema = Type.Object(
	{
		metadata: Api16MetadataWithRelationSchema,
		mediaFiles: Type.Optional(Type.Array(Api16MediaFileSchema)),
		seasons: Type.Optional(Type.Array(Api16SeasonWithEpisodesSchema)),
		userState: Type.Optional(Api16DetailsViewUserStateSchema),
		smartPlay: Type.Optional(Type.Union([Api16SmartPlaySuggestionSchema, Type.Null()])),
		specialsCount: Type.Integer(),
		similar: Type.Optional(Type.Array(Api16MetadataWithRelationSchema)),
		collection: Type.Optional(Type.Union([Api16CollectionWithRelationsSchema, Type.Null()])),
		actions: Type.Optional(Api16ResourceActionsSchema),
	},
	{ $id: "Api16DetailsViewResponse" },
);
export type Api16DetailsViewResponse = Static<typeof Api16DetailsViewResponseSchema>;

/** The pre-wire details bundle read by the compat layer before `toApi16DetailsView` maps its 1.6 names. */
export interface Api16DetailsViewRead {
	metadata: Api16MetadataWithRelation;
	mediaFiles: Api16MediaFile[];
	seasons: Api16SeasonWithEpisodes[];
	userState: Api16DetailsViewReadUserState;
	smartPlay: Api16SmartPlaySuggestion | null;
	specialsCount: number;
	similar?: Api16MetadataWithRelation[];
	collection?: Api16CollectionWithRelations | null;
	actions?: Api16CodedResourceActions;
}

export const API_1_6_DETAILS_VIEW_SECTIONS = ["similar", "collection", "mediaFiles", "seasons", "smartPlay", "userState"] as const;
export type Api16DetailsViewSection = (typeof API_1_6_DETAILS_VIEW_SECTIONS)[number];

/** Query of `GET /metadata/:id/details-view` in the frozen 1.6 contract. */
export interface Api16DetailsViewQuery {
	fields?: string | undefined;
	include?: Api16DetailsViewSection[] | undefined;
}
