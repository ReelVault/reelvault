import { bench, fmtMs, printTable, suiteArgs, summarizeLatencies, task } from "benchkit";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { episodesRepository } from "@/repositories/catalog/episodes.repository";
import { clearSimilarIdsCache } from "@/repositories/catalog/metadata/metadata-recommendations.reader";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { moviesRepository } from "@/repositories/catalog/movies.repository";
import { peopleRepository } from "@/repositories/catalog/people.repository";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import { watchedHistoryRepository } from "@/repositories/users/watched-history/watched-history.repository";

import { seedCatalog } from "./lib/seed.utils";

export const meta = {
	description: "Repository read paths on an isolated DB (metadata list/detail/similar, watched-history, projected lists)",
};

const PROFILE_ID = "profile-bench";
const MOVIE_ID = "meta-0000001";

const args = suiteArgs();

console.log("[repositories] migrating isolated benchmark database...");
databaseFactory.migrate();
console.log(`[repositories] seeding ${args.rows} catalog rows...`);
seedCatalog(databaseFactory.sqlite, {
	rows: args.rows,
	repositoryExtras: true,
	multiGenreTitles: true,
	people: 200,
	history: { profileId: PROFILE_ID, everyNth: 3, duration: 6000 },
	series: { shows: 2, seasons: 2, episodesPerSeason: 10 },
	profile: { id: PROFILE_ID },
	analyze: true,
});

bench("metadataRepository.findPage (full list, 24)", async () => await metadataRepository.findPage({ limit: 24 }), {
	warmup: 5,
	iterations: args.iterations,
});
bench(
	"metadataRepository.findPage (projected, 24)",
	async () => await metadataRepository.findPage({ limit: 24, fields: "id,title,type,releaseDate" }),
	{ warmup: 5, iterations: args.iterations },
);
bench(
	// No seeded title carries all three genres, so the page never fills early:
	// every iteration evaluates the predicate over the whole seeded catalog,
	// which is the selective multi-genre shape the real catalog shows.
	"metadataRepository.findPage (genreMode=all, 3 genres unmatched, 24)",
	async () => await metadataRepository.findPage({ limit: 24, genreIds: "genre-0,genre-3,genre-9", genreMode: "all" }),
	{ warmup: 5, iterations: args.iterations },
);
bench(
	"metadataRepository.findPage (explicit relation fields, 24)",
	async () =>
		await metadataRepository.findPage({
			limit: 24,
			fields: "id,title,collections,companies,genres,keywords,cast,crew,images,rating,providers,lockedFields",
		}),
	{ warmup: 5, iterations: args.iterations },
);
bench("metadataRepository.findOne (movie detail)", async () => await metadataRepository.findById({ primaryId: MOVIE_ID }), {
	warmup: 5,
	iterations: args.iterations,
});
bench(
	"metadataRepository.getMoreLikeThis (limit 12)",
	async () => await metadataRepository.getMoreLikeThis({ metadataId: MOVIE_ID, limit: 12, offset: 0 }),
	{ warmup: 5, iterations: args.iterations },
);
bench("watchedHistoryRepository.findPage (limit 50)", async () => await watchedHistoryRepository.findPage(PROFILE_ID, { limit: 50 }), {
	warmup: 5,
	iterations: args.iterations,
});
bench("peopleRepository.findPage (projected, 24)", async () => await peopleRepository.findPage({ limit: 24, fields: "id,name" }), {
	warmup: 5,
	iterations: args.iterations,
});
bench("moviesRepository.findPage (projected, 24)", async () => await moviesRepository.findPage({ limit: 24, fields: "id,metadataId" }), {
	warmup: 5,
	iterations: args.iterations,
});
bench(
	"episodesRepository.findPage (projected, 24)",
	async () => await episodesRepository.findPage({ limit: 24, fields: "id,title,seasonId" }),
	{ warmup: 5, iterations: args.iterations },
);
bench("librariesRepository.findPage (projected, 24)", async () => await librariesRepository.findPage({ limit: 24, fields: "id,name" }), {
	warmup: 5,
	iterations: args.iterations,
});
bench(
	"mediaRepository.findPage (projected subtitles, 24)",
	async () => await mediaRepository.findPage({ limit: 24, fields: "id,fileName,subtitles.id,subtitles.language" }),
	{ warmup: 5, iterations: args.iterations },
);
bench(
	"metadataRepository.findRecentlyAddedByTypes (movie+tv, 20)",
	async () => await metadataRepository.findRecentlyAddedByTypes(["movie", "tv_show"], 20),
	{ warmup: 5, iterations: args.iterations },
);
bench("metadataRepository.findRootsById (prepared shape)", async () => await metadataRepository.findRootsById(MOVIE_ID), {
	warmup: 5,
	iterations: args.iterations,
});
bench(
	"playbackRepository.findProgressUpdateData (prepared shape)",
	async () => await playbackRepository.findProgressUpdateData(`mf-${MOVIE_ID}`, PROFILE_ID),
	{ warmup: 5, iterations: args.iterations },
);
bench(
	"playbackRepository.findMediaFileWithMetadata (prepared shape)",
	async () => await playbackRepository.findMediaFileWithMetadata(`mf-${MOVIE_ID}`),
	{ warmup: 5, iterations: args.iterations },
);
bench(
	"playbackRepository.upsertProgress (prepared shape)",
	async () =>
		await playbackRepository.upsertProgress({
			profileId: PROFILE_ID,
			fileId: `mf-${MOVIE_ID}`,
			position: 1000,
			duration: 6000,
			completed: false,
		}),
	{ warmup: 5, iterations: args.iterations },
);

task("similar: cold and warm hydrated pages", async () => {
	const query = { metadataId: MOVIE_ID, limit: 12, offset: 0 };
	clearSimilarIdsCache();
	const coldStartedAt = performance.now();
	const cold = await metadataRepository.getMoreLikeThis(query);
	const coldMs = performance.now() - coldStartedAt;
	const warmLatencies: number[] = [];
	for (let index = 0; index < 9; index++) {
		const startedAt = performance.now();
		const warm = await metadataRepository.getMoreLikeThis(query);
		warmLatencies.push(performance.now() - startedAt);
		if (warm.data[0]?.id !== cold.data[0]?.id) throw new Error("Cached page changed the ranked result");
	}
	const warm = summarizeLatencies(warmLatencies);
	printTable(
		"Similar titles (seeded catalog, one title, 12 results)",
		["cold", "warm p50", "warm p95", "rows"],
		[[fmtMs(coldMs), fmtMs(warm.p50Ms), fmtMs(warm.p95Ms), String(cold.data.length)]],
	);

	return { ok: cold.data.length === 12 && cold.total >= 12 };
});
