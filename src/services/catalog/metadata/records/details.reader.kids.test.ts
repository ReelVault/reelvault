// awaits: sequential-file — the details reads use the catalog rows written during setup
import { afterEach, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { seedRatedTitles } from "../../../../../tests/helpers/kids-policy.fixture";
import { insertGenres } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { getDetailsView } from "./details.reader";

const db = useTestDatabase();

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

test("details hides a title above the kids ceiling while the adult view keeps it", async () => {
	await seedRatedTitles(db.client());
	systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");

	await expect(getDetailsView("movie-r", "profile-kids", undefined, { include: [] })).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
	});
	const adult = await getDetailsView("movie-r", "profile-adult", undefined, { include: [] });

	expect(adult.metadata.id).toBe("movie-r");
});

test("requesting the rating field cannot resurrect an excluded details title", async () => {
	await seedRatedTitles(db.client());
	systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");

	await expect(
		getDetailsView("movie-r", "profile-kids", undefined, { include: [], fields: "id,title,contentRating" }),
	).rejects.toMatchObject({ category: "not_found", code: "entity.not_found" });
});

test("an explicit ceiling on a non-kids profile hides the same details title", async () => {
	await seedRatedTitles(db.client());

	await expect(getDetailsView("movie-r", "profile-capped", undefined, { include: [] })).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
	});
	const adult = await getDetailsView("movie-r", "profile-adult", undefined, { include: [] });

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
	systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");

	const kids = await getDetailsView("movie-g", "profile-kids", undefined, { include: ["similar"] });
	const adult = await getDetailsView("movie-g", "profile-adult", undefined, { include: ["similar"] });

	type DetailsView = Awaited<ReturnType<typeof getDetailsView>>;
	const similarOf = (view: DetailsView): string[] => {
		if (!("similar" in view && Array.isArray(view.similar))) return [];

		return view.similar.flatMap((row) =>
			typeof row === "object" && row !== null && "id" in row && typeof row.id === "string" ? [row.id] : [],
		);
	};

	expect(similarOf(kids)).not.toContain("movie-r");
	expect(similarOf(adult)).toContain("movie-r");
});
