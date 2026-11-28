import { describe, expect, test } from "bun:test";
import {
	CollectionIdParams,
	CompanyIdParams,
	EpisodeIdParams,
	FileNameParams,
	GenreIdParams,
	IdParams,
	ImageIdParams,
	idParams,
	JobIdParams,
	KeywordIdParams,
	LibraryIdParams,
	LibraryPathParams,
	MediaFileArtifactParams,
	MediaFileIdParams,
	MetadataIdParams,
	OperationIdParams,
	PersonIdParams,
	SeasonIdParams,
	SessionIdParams,
	SessionSegmentParams,
	UserIdParams,
	UserProfileIdParams,
	UserSessionParams,
} from "./route-params.schema";

const wrappers = {
	IdParams,
	MetadataIdParams,
	CollectionIdParams,
	CompanyIdParams,
	LibraryIdParams,
	SessionIdParams,
	MediaFileIdParams,
	JobIdParams,
	UserIdParams,
	UserProfileIdParams,
	OperationIdParams,
	GenreIdParams,
	KeywordIdParams,
	SeasonIdParams,
	EpisodeIdParams,
	PersonIdParams,
	ImageIdParams,
	MediaFileArtifactParams,
	LibraryPathParams,
	SessionSegmentParams,
	UserSessionParams,
	FileNameParams,
};

const expectedKeys = {
	IdParams: ["id"],
	MetadataIdParams: ["metadataId"],
	CollectionIdParams: ["collectionId"],
	CompanyIdParams: ["companyId"],
	LibraryIdParams: ["libraryId"],
	SessionIdParams: ["sessionId"],
	MediaFileIdParams: ["mediaFileId"],
	JobIdParams: ["jobId"],
	UserIdParams: ["userId"],
	UserProfileIdParams: ["userId", "profileId"],
	OperationIdParams: ["operationId"],
	GenreIdParams: ["genreId"],
	KeywordIdParams: ["keywordId"],
	SeasonIdParams: ["seasonId"],
	EpisodeIdParams: ["episodeId"],
	PersonIdParams: ["personId"],
	ImageIdParams: ["imageId"],
	MediaFileArtifactParams: ["mediaFileId", "artifactId"],
	LibraryPathParams: ["libraryId", "pathId"],
	SessionSegmentParams: ["sessionId", "segment"],
	UserSessionParams: ["userId", "sessionId"],
	FileNameParams: ["fileName"],
} as const;

function openApiParamShape(keys: readonly string[]) {
	return {
		type: "object",
		required: [...keys],
		properties: Object.fromEntries(keys.map((key) => [key, { minLength: 1, type: "string" }])),
	};
}

describe("idParams", () => {
	test("keeps every migrated param name and identifier shape", () => {
		const actual: unknown = Object.fromEntries(Object.entries(wrappers).map(([name, schema]) => [name, structuredClone(schema)]));
		const expected: unknown = Object.fromEntries(Object.entries(expectedKeys).map(([name, keys]) => [name, openApiParamShape(keys)]));

		expect(actual).toEqual(expected);
	});

	test("builds a multi-key param object with every key required", () => {
		const actual: unknown = structuredClone(idParams("libraryId", "pathId"));

		expect(actual).toEqual(openApiParamShape(["libraryId", "pathId"]));
	});
});
