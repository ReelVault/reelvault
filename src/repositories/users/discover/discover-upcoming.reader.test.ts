import { expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { seedTitle } from "../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findUpcoming } from "./discover-upcoming.reader";

const db = useTestDatabase();

const boundaryTitles = [
	{ id: "meta-before", movie: "movie-before", date: "2026-01-31" },
	{ id: "meta-from", movie: "movie-from", date: "2026-02-01" },
	{ id: "meta-to", movie: "movie-to", date: "2026-03-01" },
	{ id: "meta-after", movie: "movie-after", date: "2026-03-02" },
];

async function seedBoundaries(): Promise<void> {
	await seedTitle(db.client());
	for (const title of boundaryTitles) {
		await db
			.client()
			.insert(schema.metadata)
			.values({
				id: title.id,
				stableKey: `movie-${title.id}`,
				title: title.id,
				type: "movie",
				releaseDate: title.date,
			});
		await db
			.client()
			.insert(schema.movies)
			.values({ id: title.movie, stableKey: `movie-${title.id}`, metadataId: title.id });
		await db
			.client()
			.insert(schema.mediaFiles)
			.values({
				id: `mf-${title.id}`,
				libraryId: "lib-1",
				metadataId: title.id,
				movieId: title.movie,
				fileName: `${title.id}.mkv`,
				filePath: `/${title.id}.mkv`,
			});
	}
}

test("includes both boundary days of an upcoming date range", async () => {
	await seedBoundaries();

	const page = findUpcoming({ from: "2026-02-01", to: "2026-03-01", type: "movie", page: 1, limit: 10 });

	expect(page.items.map((item) => item.id)).toEqual(["meta-from", "meta-to"]);
	expect(page.total).toBe(2);
});

test("excludes the day after the range end", async () => {
	await seedBoundaries();

	const page = findUpcoming({ from: "2026-02-01", to: "2026-02-28", type: "movie", page: 1, limit: 10 });

	expect(page.items.map((item) => item.id)).toEqual(["meta-from"]);
	expect(page.total).toBe(1);
});
