import { expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import {
	type MetadataRefreshDependencies,
	MetadataRefreshService,
	type MetadataRefreshTrigger,
} from "@/services/catalog/metadata/refresh/metadata-refresh.service";

import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

type RefreshPolicy = "auto" | "manual" | "never";

const db = useTestDatabase();

async function seedPolicy(policy: RefreshPolicy, level: "path" | "library"): Promise<void> {
	const client = db.client();
	await insertMovieMediaFile(client, "/media/movie.mkv", "movie-1");
	const [library] = await client.select({ id: schema.libraries.id }).from(schema.libraries).where(eq(schema.libraries.name, "Movies"));
	if (!library) throw new Error("Expected the movie library to exist");

	await client.insert(schema.libraryPaths).values({
		libraryId: library.id,
		stableKey: "movie-path",
		path: "/media",
		// NULL at path level inherits the library override; "inherit" is a value.
		metadataRefreshPolicy: level === "path" ? policy : undefined,
	});
	if (level === "library") {
		await client.update(schema.libraries).set({ metadataRefreshPolicy: policy }).where(eq(schema.libraries.id, library.id));
	}
}

function createDependencies(): { dependencies: MetadataRefreshDependencies; calls: string[] } {
	const calls: string[] = [];
	const dependencies: MetadataRefreshDependencies = {
		findMetadata: async (metadataId) => ({
			id: metadataId,
			type: "movie",
			primaryProviderId: "tmdb",
			providers: [{ name: "tmdb", externalId: "1" }],
		}),
		fetchProviderDetails: (providerId) => {
			calls.push(`fetch:${providerId}`);

			return Promise.resolve({ externalId: "1", title: "Provider title", releaseDate: "2024-01-01", popularity: 7 });
		},
		transformMetadata: async (candidate) => candidate,
		updateMetadata: () => {
			calls.push("update");

			return Promise.resolve();
		},
		publishRefreshed: () => {
			calls.push("publish");
		},
	};

	return { dependencies, calls };
}

async function refresh(trigger: MetadataRefreshTrigger | undefined) {
	const { dependencies, calls } = createDependencies();
	const result = await new MetadataRefreshService(dependencies).refresh("movie-1", trigger ? { trigger } : {});

	return { result, calls };
}

test("a never library skips a scheduled refresh without fetching or publishing", async () => {
	await seedPolicy("never", "path");

	await expect(refresh("scheduled")).resolves.toEqual({ result: { metadataId: "movie-1", providerId: "tmdb" }, calls: [] });
});

test("a manual library skips a bulk refresh", async () => {
	await seedPolicy("manual", "path");

	await expect(refresh("bulk")).resolves.toEqual({ result: { metadataId: "movie-1", providerId: "tmdb" }, calls: [] });
});

test("a never library set on the library row also skips a scan refresh", async () => {
	await seedPolicy("never", "library");

	await expect(refresh("scan")).resolves.toEqual({ result: { metadataId: "movie-1", providerId: "tmdb" }, calls: [] });
});

test("an auto library keeps refreshing on a scheduled trigger", async () => {
	await seedPolicy("auto", "path");

	await expect(refresh("scheduled")).resolves.toEqual({
		result: { metadataId: "movie-1", providerId: "tmdb" },
		calls: ["fetch:tmdb", "update", "publish"],
	});
});

test("a scheduled refresh follows the policy of the title's first file, not its lowest path", async () => {
	await seedPolicy("never", "path");
	const client = db.client();
	const [base] = await client.select().from(schema.mediaFiles).where(eq(schema.mediaFiles.metadataId, "movie-1"));
	if (!base) throw new Error("Expected the seeded media file");
	await client.insert(schema.mediaFiles).values({
		libraryId: base.libraryId,
		metadataId: "movie-1",
		movieId: base.movieId,
		filePath: "/aaa/movie.mkv",
		fileName: "movie.mkv",
	});

	await expect(refresh("scheduled")).resolves.toEqual({ result: { metadataId: "movie-1", providerId: "tmdb" }, calls: [] });
});

test("an explicit single-id refresh still refreshes a never library", async () => {
	await seedPolicy("never", "path");

	await expect(refresh(undefined)).resolves.toEqual({
		result: { metadataId: "movie-1", providerId: "tmdb" },
		calls: ["fetch:tmdb", "update", "publish"],
	});
	await expect(refresh("explicit")).resolves.toEqual({
		result: { metadataId: "movie-1", providerId: "tmdb" },
		calls: ["fetch:tmdb", "update", "publish"],
	});
});
