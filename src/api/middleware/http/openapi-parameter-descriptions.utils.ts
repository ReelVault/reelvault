import { isRecord } from "@/utils/types/type.utils";

/**
 * The server's parameter glossary, keyed by parameter name. The plugin emits
 * TypeBox field schemas verbatim, so a description declared at construction
 * lands inside the parameter's `schema`; the SDK's shared query schemas carry
 * none at all. Stamping one description here, at publish time, keeps a single
 * glossary for every spelling of a parameter (`page`, `limit`, ids, filters)
 * instead of restating it at every route.
 */
const PARAMETER_DESCRIPTIONS: Readonly<Record<string, string>> = {
	// Headers
	"idempotency-key": "Idempotency key; retrying with the same key returns the original result instead of running the operation again.",
	// Path parameters
	artifactId: "Media file artifact identifier.",
	collectionId: "Collection identifier.",
	companyId: "Production company identifier.",
	episodeId: "Episode identifier.",
	fileId: "File identifier.",
	fileName: "Name of the file addressed by this route.",
	genreId: "Genre identifier.",
	historyId: "Watched-history entry identifier.",
	id: "Identifier of the addressed resource.",
	imageId: "Image identifier.",
	itemId: "Playlist item identifier.",
	jobId: "Download job identifier.",
	keywordId: "Keyword identifier.",
	kind: "Artwork kind being set (for example `poster` or `backdrop`).",
	libraryId: "Library identifier.",
	link: "Cast link token; the credential that authorizes a cast receiver to play this session.",
	mediaFileId: "Media file identifier.",
	metadataId: "Title (metadata) identifier.",
	operationId: "Worker operation identifier.",
	pathId: "Library path identifier.",
	personId: "Person identifier.",
	playlistId: "Playlist identifier.",
	pluginId: "Plugin identifier.",
	profileId: "Profile identifier.",
	providerId: "External provider identifier.",
	repositoryId: "Plugin repository identifier.",
	seasonId: "Season identifier.",
	segment: "Playback segment name within the session.",
	sessionId: "Playback session identifier.",
	userId: "User identifier.",
	workerId: "Worker identifier.",
	// Pagination, projection and includes
	page: "Page number, starting at 1.",
	limit: "Maximum number of entries per page.",
	cursor: "Opaque pagination cursor from a previous page's `nextCursor`.",
	fields: "Comma-separated field names to project; omitted means the full core.",
	include: "Comma-separated opt-in fragments to add to the core response.",
	sortBy: "Field to sort by.",
	sortOrder: "Sort direction (`asc` or `desc`).",
	// Text and identity filters
	q: "Free-text search query.",
	name: "Only entries whose name matches (substring, case-insensitive).",
	title: "Only titles whose title matches.",
	label: "Only subtitles with this label.",
	type: "Only entries of this type.",
	types: "Only entries of any of these types.",
	status: "Only entries with this status.",
	statuses: "Only entries with any of these statuses.",
	action: "Only entries with this action.",
	actorUserId: "Only entries performed by this administrator.",
	source: "Only entries from this source.",
	reason: "Reason associated with this filter or request.",
	exclude: "Exclude entries matching this text.",
	startsWith: "Only entries whose name starts with this prefix.",
	filePath: "Only items at this file path.",
	path: "Directory path on the server to list.",
	foldersFirst: "Directory browsing: sort folders before files.",
	// Dates, ranges and numbers
	from: "Start of the range to include (RFC 3339).",
	to: "End of the range to include (RFC 3339).",
	addedFrom: "Only items added at or after this timestamp (RFC 3339).",
	addedTo: "Only items added before this timestamp (RFC 3339).",
	createdFrom: "Only records created at or after this timestamp (RFC 3339).",
	createdTo: "Only records created before this timestamp (RFC 3339).",
	lastActiveFrom: "Only sessions last active at or after this timestamp (RFC 3339).",
	lastActiveTo: "Only sessions last active before this timestamp (RFC 3339).",
	lastWatchedFrom: "Only items last watched at or after this timestamp (RFC 3339).",
	lastWatchedTo: "Only items last watched before this timestamp (RFC 3339).",
	watchedAtFrom: "Only history entries watched at or after this timestamp (RFC 3339).",
	watchedAtTo: "Only history entries watched before this timestamp (RFC 3339).",
	releaseDateFrom: "Only titles released at or after this date (RFC 3339).",
	releaseDateTo: "Only titles released before this date (RFC 3339).",
	airDate: "Only episodes whose air date matches this date.",
	year: "Release year filter.",
	yearFrom: "Only titles released in this year or later.",
	yearTo: "Only titles released in this year or earlier.",
	decade: "Only titles from this decade (for example `1990`).",
	days: "Number of days to look back.",
	hours: "Number of hours to look back.",
	count: "Maximum number of episodes in the download plan window.",
	window: "Time window the ranking covers (for example `week`).",
	range: "Time range to aggregate over.",
	durationFrom: "Minimum duration.",
	durationTo: "Maximum duration.",
	minDurationMinutes: "Minimum duration in minutes.",
	maxDurationMinutes: "Maximum duration in minutes.",
	runtimeFrom: "Minimum runtime in minutes.",
	runtimeTo: "Maximum runtime in minutes.",
	sizeFrom: "Minimum file size in bytes.",
	sizeTo: "Maximum file size in bytes.",
	bitrateFrom: "Minimum bitrate.",
	bitrateTo: "Maximum bitrate.",
	episodeNumber: "Episode number within its season.",
	seasonNumber: "Season number within its series.",
	streamIndex: "Index of the stream within the media file.",
	minItems: "Minimum number of metadata items a collection must hold.",
	minMatchScore: "Minimum match score.",
	maxMatchScore: "Maximum match score.",
	// Catalog filters
	libraryIds: "Only items in any of these libraries.",
	genreIds: "Only titles with any of these genres.",
	excludeGenreIds: "Exclude titles with any of these genres.",
	genreMode: "How multiple genre filters combine (`any` or `all`).",
	keywordIds: "Only titles with any of these keywords.",
	collectionIds: "Only titles in any of these collections.",
	personIds: "Only titles whose cast or crew includes any of these people.",
	crewIds: "Only titles whose crew includes any of these people.",
	companyIds: "Only titles associated with any of these production companies.",
	castIds: "Only titles whose cast includes any of these people.",
	metadataIds: "Only these titles (comma-separated).",
	fileIds: "Only these media files (comma-separated).",
	originCountry: "Only titles from this country of origin (ISO 3166 code).",
	hasMediaFiles: "Only titles that have media files; `false` selects titles without any.",
	hasPoster: "Only titles that have a poster.",
	available: "Only items currently available to play.",
	// Media and image filters
	audioCodec: "Only media files whose audio codec matches.",
	videoCodec: "Only media files whose video codec matches.",
	audioLanguage: "Preferred audio language (ISO 639 language code).",
	subtitleLanguage: "Preferred subtitle language (ISO 639 language code).",
	language: "Language code filter (ISO 639).",
	hdr: "Only media files with this HDR tone mapping.",
	resolution: "Only media files at this resolution.",
	format: "Output format for this export or download.",
	formatName: "Subtitle format name (for example `srt` or `webvtt`).",
	imageTypes: "Only images of these types.",
	quality: "Requested quality of the generated output.",
	width: "Width in pixels.",
	height: "Height in pixels.",
	w: "Alias of `width`, in pixels.",
	h: "Alias of `height`, in pixels.",
	v: "Version of the requested representation.",
	// Watch state and facets
	watched: "Only watched items.",
	unwatched: "Only unwatched items.",
	unwatchedFirst: "Sort unwatched items first.",
	watchedStatus: "Filter by watch status (for example `watched`, `unwatched` or `in-progress`).",
	rating: "Only titles in this rating bucket.",
	ratingFrom: "Minimum user rating.",
	ratingTo: "Maximum user rating.",
	userRating: "Only titles with this user rating.",
	inDefaultList: "Only titles in the default playlist; `false` selects titles outside it.",
	blocked: "Only findings in this blocked state.",
	completed: "Only download jobs with this completion state.",
	lowConfidence: "Only low-confidence matches.",
	missingTranslation: "Only subtitles missing a translation.",
	isDefault: "Only default entries.",
	isEnabled: "Only enabled entries.",
	isForced: "Only forced subtitles.",
	// Admin and system filters
	level: "Only log entries at this level.",
	module: "Only log entries from this module.",
	resourceType: "Only audit entries for this resource type.",
	requestId: "Only audit entries with this request id.",
	ipAddress: "Only sessions from this IP address.",
	role: "Only users with this role.",
	groups: "Facet groups to compute counts for.",
	groupBy: "Field to group results by.",
	facets: "Comma-separated facet groups to include counts for.",
	externalId: "External identifier for the lookup (for example a TMDB id).",
	movieId: "External movie identifier for the lookup.",
	// Playback and realtime
	dryRun: "When true, report what would happen without changing anything.",
	scope: "Scope of the operation.",
	since: "Last event sequence the client saw; replay starts after it.",
	compact: "Opt in to the compact event envelope (`1`).",
	siblings: "Include sibling libraries in the result.",
	includeDismissed: "Include dismissed suggestions.",
	includeEpisodes: "Include episode rows in the result.",
	fresh: "Bypass the cached health result and re-run the checks (administrators only).",
	read: "Only notifications with this read state.",
};

function schemaDescription(parameter: Record<string, unknown>): string | undefined {
	if (!isRecord(parameter.schema)) return undefined;
	const description = parameter.schema.description;
	return typeof description === "string" && description.length > 0 ? description : undefined;
}

function describeParameter(parameter: unknown): void {
	if (!isRecord(parameter) || typeof parameter.name !== "string") return;
	if (typeof parameter.description === "string" && parameter.description.length > 0) return;
	const description = schemaDescription(parameter) ?? PARAMETER_DESCRIPTIONS[parameter.name];
	if (description !== undefined) parameter.description = description;
}

function describeOperationParameters(operation: unknown): void {
	if (!(isRecord(operation) && Array.isArray(operation.parameters))) return;
	for (const parameter of operation.parameters) describeParameter(parameter);
}

/** Stamps a description on every parameter that lacks one: the schema's own first, then the glossary by name. */
export function describeSpecParameters(document: unknown): unknown {
	if (!(isRecord(document) && isRecord(document.paths))) return document;
	for (const pathItem of Object.values(document.paths)) {
		if (!isRecord(pathItem)) continue;
		for (const operation of Object.values(pathItem)) describeOperationParameters(operation);
	}
	return document;
}
