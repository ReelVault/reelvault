// awaits: sequential-file — search reads the catalog rows and ratings written during setup
import { afterEach, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { seedRatedTitles } from "../../../tests/helpers/kids-policy.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { searchUniversal } from "./universal-search.service";

const db = useTestDatabase();

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

test("search hides an excluded title from a kids profile but leaves an adult page unchanged", async () => {
	await seedRatedTitles(db.client());
	systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");
	const query = { q: "matrix", page: 1, limit: 24 };

	const kids = await searchUniversal(query, "profile-kids");
	const adult = await searchUniversal(query, "profile-adult");

	expect(kids.data.map((hit) => hit.id)).toEqual(["movie-g"]);
	expect(kids.total).toBe(1);
	expect(kids.totalPages).toBe(1);
	expect(adult.data.map((hit) => hit.id).toSorted()).toEqual(["movie-g", "movie-r"]);
	expect(adult.total).toBe(2);
});

test("asking for contentRating in fields cannot resurrect an excluded search hit", async () => {
	await seedRatedTitles(db.client());
	systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");

	const query = { q: "matrix", fields: "id,title,contentRating", limit: 24 };
	const kids = await searchUniversal(query, "profile-kids");
	const adult = await searchUniversal(query, "profile-adult");

	expect(kids.data.map((hit) => hit.id)).toEqual(["movie-g"]);
	expect(Object.keys(kids.data[0] ?? {})).toEqual(["id", "title"]);
	expect(adult.data.map((hit) => hit.id).toSorted()).toEqual(["movie-g", "movie-r"]);
});

test("an explicit ceiling on a non-kids profile is honored by search", async () => {
	await seedRatedTitles(db.client());

	const capped = await searchUniversal({ q: "matrix", limit: 24 }, "profile-capped");
	const adult = await searchUniversal({ q: "matrix", limit: 24 }, "profile-adult");

	expect(capped.data.map((hit) => hit.id)).toEqual(["movie-g"]);
	expect(capped.total).toBe(1);
	expect(adult.data.map((hit) => hit.id).toSorted()).toEqual(["movie-g", "movie-r"]);
});
