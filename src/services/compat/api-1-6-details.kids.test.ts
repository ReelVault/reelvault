// awaits: sequential-file — the details reads use the catalog rows written during setup
import { afterEach, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { clearPolicyState, seedRatedTitles } from "../../../tests/helpers/kids-policy.fixture";
import { insertGenres, insertMetadata } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { readLegacyDetailsView } from "./api-1-6-details.reader";

const db = useTestDatabase();

type DetailsView = Awaited<ReturnType<typeof readLegacyDetailsView>>;

function similarOf(view: DetailsView): string[] {
	if (!("similar" in view && Array.isArray(view.similar))) return [];

	return view.similar.flatMap((row) =>
		typeof row === "object" && row !== null && "id" in row && typeof row.id === "string" ? [row.id] : [],
	);
}

afterEach(() => {
	clearPolicyState();
});

test("details hides a title above the kids ceiling while the adult view keeps it", async () => {
	await seedRatedTitles(db.client());

	await expect(readLegacyDetailsView("movie-r", "profile-kids", undefined, { include: [] })).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
	});
	const adult = await readLegacyDetailsView("movie-r", "profile-adult", undefined, { include: [] });

	expect(adult.metadata.id).toBe("movie-r");
});

test("requesting the rating field cannot resurrect an excluded details title", async () => {
	await seedRatedTitles(db.client());

	await expect(
		readLegacyDetailsView("movie-r", "profile-kids", undefined, { include: [], fields: "id,title,contentRating" }),
	).rejects.toMatchObject({ category: "not_found", code: "entity.not_found" });
});

test("an explicit ceiling on a non-kids profile hides the same details title", async () => {
	await seedRatedTitles(db.client());

	await expect(readLegacyDetailsView("movie-r", "profile-capped", undefined, { include: [] })).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
	});
	const adult = await readLegacyDetailsView("movie-r", "profile-adult", undefined, { include: [] });

	expect(adult.metadata.id).toBe("movie-r");
});

test("the similar section of an allowed title excludes titles above the ceiling", async () => {
	await seedRatedTitles(db.client());
	const client = db.client();
	await insertGenres(client, [{ id: "genre-1", stableKey: "genre:action", name: "Action" }]);
	await client.insert(schema.metadataGenres).values([
		{ metadataId: "movie-g", genreId: "genre-1" },
		{ metadataId: "movie-r", genreId: "genre-1" },
	]);

	const kids = await readLegacyDetailsView("movie-g", "profile-kids", undefined, { include: ["similar"] });
	const adult = await readLegacyDetailsView("movie-g", "profile-adult", undefined, { include: ["similar"] });

	expect(similarOf(kids)).not.toContain("movie-r");
	expect(similarOf(adult)).toContain("movie-r");
});

test("the similar section of a restricted profile fills its page from allowed titles beyond the blocked ranking window", async () => {
	await seedRatedTitles(db.client());
	const client = db.client();
	await insertGenres(client, [
		{ id: "genre-action", stableKey: "genre:action", name: "Action" },
		{ id: "genre-scifi", stableKey: "genre:scifi", name: "Sci-Fi" },
	]);
	const blockedIds = Array.from({ length: 15 }, (_, index) => `movie-r-blocked-${String(index).padStart(2, "0")}`);
	const allowedIds = Array.from({ length: 13 }, (_, index) => `movie-g-allowed-${String(index).padStart(2, "0")}`);
	await insertMetadata(client, [
		...blockedIds.map((id) => ({
			id,
			stableKey: id,
			title: id,
			type: "movie" as const,
			releaseDate: "2020-01-01",
			contentRating: "R",
		})),
		...allowedIds.map((id) => ({
			id,
			stableKey: id,
			title: id,
			type: "movie" as const,
			releaseDate: "2020-01-01",
			contentRating: "G",
		})),
	]);
	await client.insert(schema.metadataGenres).values([
		{ metadataId: "movie-g", genreId: "genre-action" },
		{ metadataId: "movie-g", genreId: "genre-scifi" },
		...blockedIds.flatMap((metadataId) => [
			{ metadataId, genreId: "genre-action" },
			{ metadataId, genreId: "genre-scifi" },
		]),
		...allowedIds.map((metadataId) => ({ metadataId, genreId: "genre-action" })),
	]);

	const kids = await readLegacyDetailsView("movie-g", "profile-kids", undefined, { include: ["similar"], fields: "id,title" });
	const adult = await readLegacyDetailsView("movie-g", "profile-adult", undefined, { include: ["similar"], fields: "id,title" });

	const kidsIds = similarOf(kids);
	const adultIds = similarOf(adult);
	expect(kidsIds).toEqual(allowedIds.toReversed().slice(0, 12));
	expect(kidsIds.some((id) => blockedIds.includes(id))).toBe(false);
	expect(adultIds).toEqual(blockedIds.toReversed().slice(0, 12));
	const [firstKidsRow] = kids.similar ?? [];
	expect(Object.keys(firstKidsRow ?? {}).toSorted()).toEqual(["id", "title"]);
});
