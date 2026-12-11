import { t } from "elysia";
import { MAX_REQUEST_BODY_BYTES } from "@/config/server/server.constants";
import { PLUGIN_IDENTIFIER_PATTERN } from "@/plugins/shared/plugin.constants";

/** Shared route-param schemas — one definition per path parameter so ID
 * validation rules (length caps etc.) never drift between route files. */

/** The identifier shape every path parameter accepts. */
const idField = t.String({ minLength: 1 });

/** Builds a param object whose keys all share the identifier rule. */
export function idParams<const TKeys extends readonly string[]>(...keys: TKeys) {
	const properties: Record<string, typeof idField> = {};
	for (const key of keys) properties[key] = idField;
	const typed: Record<TKeys[number], typeof idField> = properties;

	return t.Object(typed);
}

export const IdParams = idParams("id");

export const MetadataIdParams = idParams("metadataId");

export const CollectionIdParams = idParams("collectionId");

export const CompanyIdParams = idParams("companyId");

export const LibraryIdParams = idParams("libraryId");

export const SessionIdParams = idParams("sessionId");

export const MediaFileIdParams = idParams("mediaFileId");

export const JobIdParams = idParams("jobId");

export const PluginIdParams = t.Object({
	pluginId: t.String({ minLength: 1, maxLength: 128, pattern: PLUGIN_IDENTIFIER_PATTERN.source }),
});

export const UserIdParams = idParams("userId");

export const UserProfileIdParams = idParams("userId", "profileId");

export const OperationIdParams = idParams("operationId");

export const WorkerIdParams = t.Object({ workerId: t.String({ minLength: 1, maxLength: 128 }) });

export const RepositoryIdParams = t.Object({ repositoryId: t.String({ minLength: 1, maxLength: 64 }) });

export const GenreIdParams = idParams("genreId");

export const KeywordIdParams = idParams("keywordId");

export const SeasonIdParams = idParams("seasonId");

export const EpisodeIdParams = idParams("episodeId");

export const PersonIdParams = idParams("personId");

export const ImageIdParams = idParams("imageId");

export const MediaFileArtifactParams = idParams("mediaFileId", "artifactId");

export const ProviderIdParams = t.Object({ providerId: t.String({ minLength: 1, maxLength: 128 }) });

export const LibraryPathParams = idParams("libraryId", "pathId");

export const SessionSegmentParams = idParams("sessionId", "segment");

export const UserSessionParams = idParams("userId", "sessionId");

export const FileNameParams = idParams("fileName");

export const LogFileQuery = t.Object({ fileId: t.Optional(t.String()) });

export const PluginArchiveUpload = t.Object({ file: t.File({ maxSize: MAX_REQUEST_BODY_BYTES }) });
