import { PLUGIN_ID_PATTERN } from "@reelvault/sdk/plugin";
import { t } from "elysia";

import { MAX_REQUEST_BODY_BYTES } from "@/config/server/server.constants";

/** Shared route-param schemas — one definition per path parameter so ID
 * validation rules (length caps etc.) never drift between route files. */

/** The description of an `…Id` path parameter after its key (`jobId` → "Job identifier."); other keys keep the glossary's text. */
function idDescription(key: string) {
	if (key === "id") return "Identifier of the addressed resource.";
	if (!key.endsWith("Id")) return;
	const words = key
		.slice(0, -2)
		.replaceAll(/([a-z0-9])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.split(" ");
	const phrase = words.join(" ");
	return `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)} identifier.`;
}

/** Upper bound for one identifier in a path: a UUID is 36, a prefixed row id well under this. */
const ID_PARAM_MAX_LENGTH = 128;

/** Builds a param object whose keys all share the identifier rule. */
export function idParams<const TKeys extends readonly string[]>(...keys: TKeys) {
	const properties: Record<string, ReturnType<typeof t.String>> = {};
	for (const key of keys) {
		const description = idDescription(key);
		properties[key] = description
			? t.String({ minLength: 1, maxLength: ID_PARAM_MAX_LENGTH, description })
			: t.String({ minLength: 1, maxLength: ID_PARAM_MAX_LENGTH });
	}
	const typed: Record<TKeys[number], ReturnType<typeof t.String>> = properties;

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
	pluginId: t.String({ minLength: 1, maxLength: 128, pattern: PLUGIN_ID_PATTERN.source, description: "Plugin identifier." }),
});

export const UserIdParams = idParams("userId");

export const UserProfileIdParams = idParams("userId", "profileId");

export const OperationIdParams = idParams("operationId");

export const WorkerIdParams = t.Object({ workerId: t.String({ minLength: 1, maxLength: 128, description: "Worker identifier." }) });

export const RepositoryIdParams = t.Object({
	repositoryId: t.String({ minLength: 1, maxLength: 64, description: "Plugin repository identifier." }),
});

export const GenreIdParams = idParams("genreId");

export const KeywordIdParams = idParams("keywordId");

export const SeasonIdParams = idParams("seasonId");

export const EpisodeIdParams = idParams("episodeId");

export const PersonIdParams = idParams("personId");

export const ImageIdParams = idParams("imageId");

export const MediaFileArtifactParams = idParams("mediaFileId", "artifactId");

export const ProviderIdParams = t.Object({
	providerId: t.String({ minLength: 1, maxLength: 128, description: "External provider identifier." }),
});

export const LibraryPathParams = idParams("libraryId", "pathId");

export const SessionSegmentParams = idParams("sessionId", "segment");

export const FileNameParams = idParams("fileName");

/** A log file id; the literal `current` names the active server log. */
export const LogFileParams = idParams("fileId");

export const PluginArchiveUpload = t.Object({ file: t.File({ maxSize: MAX_REQUEST_BODY_BYTES }) });
