import { describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";

import { insertMetadata, insertPeople, selectPeople } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { peopleRepository } from "./people.repository";

const { client, sqlite } = useTestDatabase();

const CAST_CREDIT = {
	id: "42",
	name: "Ann Example",
	role: "Actor",
	character: "Hero",
	order: 0,
	popularity: 2.5,
	gender: "female" as const,
};
const CREW_CREDIT = {
	id: "77",
	name: "Ben Example",
	job: "Director",
	department: "Directing",
	popularity: 1.5,
	gender: "male" as const,
};

async function processCredits(): Promise<void> {
	await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });
	await peopleRepository.processMetadataCredits({
		metadataId: "title-1",
		providerName: "tmdb",
		cast: [CAST_CREDIT],
		crew: [CREW_CREDIT],
	});
}

async function storedPerson(externalId: string) {
	const person = (await selectPeople(client())).find((row) => row.providerExternalId === externalId);
	if (!person) throw new Error(`Expected a stored person with provider external id ${externalId}`);

	return person;
}

async function storedCastRows() {
	const rows = await client()
		.select({
			metadataId: schema.metadataCast.metadataId,
			personId: schema.metadataCast.personId,
			role: schema.metadataCast.role,
			character: schema.metadataCast.character,
			sortOrder: schema.metadataCast.sortOrder,
		})
		.from(schema.metadataCast);

	return rows.toSorted((a, b) => {
		if (a.personId < b.personId) return -1;
		if (a.personId > b.personId) return 1;
		if (a.role < b.role) return -1;
		if (a.role > b.role) return 1;

		return 0;
	});
}

async function storedCrewRows() {
	const rows = await client()
		.select({
			metadataId: schema.metadataCrew.metadataId,
			personId: schema.metadataCrew.personId,
			job: schema.metadataCrew.job,
			department: schema.metadataCrew.department,
		})
		.from(schema.metadataCrew);

	return rows.toSorted((a, b) => {
		if (a.personId < b.personId) return -1;
		if (a.personId > b.personId) return 1;
		if (a.job < b.job) return -1;
		if (a.job > b.job) return 1;

		return 0;
	});
}

/** Counts rows an UPDATE naming `name` rewrites — the people_fts_update trigger fires on exactly those. */
function trackNameUpdates(): void {
	sqlite().run("CREATE TABLE people_name_updates (n INTEGER NOT NULL)");
	sqlite().run("INSERT INTO people_name_updates VALUES (0)");
	sqlite().run(
		"CREATE TRIGGER people_name_updates_track AFTER UPDATE OF name ON people BEGIN UPDATE people_name_updates SET n = n + 1; END",
	);
}

function nameUpdateCount(): number {
	const [row] = sqlite().query<{ n: number }, []>("SELECT n FROM people_name_updates").all();
	if (!row) throw new Error("Expected the name-update counter row");

	return row.n;
}

function peopleFtsMatch(term: string): string[] {
	return sqlite()
		.query<{ id: string }, [string]>("SELECT id FROM people_fts WHERE people_fts MATCH ? ORDER BY id")
		.all(term)
		.map((row) => row.id);
}

function pinUpdatedAt(personId: string): void {
	sqlite().run("UPDATE people SET updated_at = ? WHERE id = ?", [946_684_800, personId]);
}

describe("peopleRepository.processMetadataCredits", () => {
	test("stores the provider name and external id on the person row and writes no provider rows", async () => {
		await processCredits();

		const people = await selectPeople(client());
		expect(people).toHaveLength(2);
		expect(people.find((person) => person.providerExternalId === "42")).toMatchObject({
			name: "Ann Example",
			providerName: "tmdb",
			providerExternalId: "42",
		});
		expect(people.find((person) => person.providerExternalId === "77")).toMatchObject({
			name: "Ben Example",
			providerName: "tmdb",
			providerExternalId: "77",
		});
		const [providerCount] = sqlite().query<{ n: number }, []>("SELECT count(*) AS n FROM providers").all();
		expect(providerCount?.n).toBe(0);
	});

	test("leaves the person row untouched when the same credits are processed again", async () => {
		await processCredits();
		const stored = (await selectPeople(client())).find((person) => person.providerExternalId === "42");
		if (!stored) throw new Error("Expected the credit sync to store a person");
		sqlite().run("UPDATE people SET updated_at = ? WHERE id = ?", [946_684_800, stored.id]);

		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [CAST_CREDIT],
			crew: [CREW_CREDIT],
		});

		const person = (await selectPeople(client())).find((row) => row.id === stored.id);
		expect(person?.providerName).toBe("tmdb");
		expect(person?.providerExternalId).toBe("42");
		expect(person?.updatedAt.getTime()).toBe(946_684_800_000);
	});
});

describe("peopleRepository.processMetadataCredits upsert partitions", () => {
	test("a popularity-only drift updates popularity and updated_at without naming name in the SET", async () => {
		await processCredits();
		const stored = await storedPerson("42");
		pinUpdatedAt(stored.id);
		trackNameUpdates();

		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [{ ...CAST_CREDIT, popularity: 3.5 }],
			crew: [CREW_CREDIT],
		});

		const person = await storedPerson("42");
		expect(person.name).toBe("Ann Example");
		expect(person.popularity).toBe(3.5);
		expect(person.gender).toBe("female");
		expect(person.updatedAt.getTime()).not.toBe(946_684_800_000);
		expect(nameUpdateCount()).toBe(0);
		expect(peopleFtsMatch("ann")).toEqual([stored.id]);
	});

	test("a name change updates the row, fires the name update once and reindexes the new name", async () => {
		await processCredits();
		const stored = await storedPerson("42");
		trackNameUpdates();

		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [{ ...CAST_CREDIT, name: "Ann Renamed" }],
			crew: [CREW_CREDIT],
		});

		const person = await storedPerson("42");
		expect(person.name).toBe("Ann Renamed");
		expect(person.popularity).toBe(2.5);
		expect(person.gender).toBe("female");
		expect(nameUpdateCount()).toBe(1);
		expect(peopleFtsMatch("renamed")).toEqual([stored.id]);
	});

	test("a gender-only change updates gender through the full SET", async () => {
		await processCredits();
		trackNameUpdates();

		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [{ ...CAST_CREDIT, gender: "other" as const }],
			crew: [CREW_CREDIT],
		});

		const person = await storedPerson("42");
		expect(person.name).toBe("Ann Example");
		expect(person.popularity).toBe(2.5);
		expect(person.gender).toBe("other");
		expect(nameUpdateCount()).toBe(1);
	});

	test("a mixed batch applies each partition and inserts the new person", async () => {
		await processCredits();
		const ann = await storedPerson("42");
		const ben = await storedPerson("77");
		trackNameUpdates();

		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [
				{ ...CAST_CREDIT, popularity: 9.5 },
				{ id: "77", name: "Ben Renamed", role: "Actor", character: "Hero", order: 1, popularity: 1.5, gender: "male" as const },
				{ id: "99", name: "Cara New", role: "Actor", character: "Hero", order: 2, popularity: 1.25, gender: "female" as const },
			],
		});

		const storedAnn = await storedPerson("42");
		expect(storedAnn.name).toBe("Ann Example");
		expect(storedAnn.popularity).toBe(9.5);
		expect(storedAnn.gender).toBe("female");
		const storedBen = await storedPerson("77");
		expect(storedBen.id).toBe(ben.id);
		expect(storedBen.name).toBe("Ben Renamed");
		expect(storedBen.popularity).toBe(1.5);
		const cara = await storedPerson("99");
		expect(cara.name).toBe("Cara New");
		expect(cara.popularity).toBe(1.25);
		expect(cara.gender).toBe("female");
		expect(ann.id).toBe(storedAnn.id);
		expect(nameUpdateCount()).toBe(1);
		expect(peopleFtsMatch("renamed")).toEqual([ben.id]);
		expect(peopleFtsMatch("cara")).toEqual([cara.id]);
	});

	test("a duplicate credit in one batch leaves the stored person at the first entry's values", async () => {
		await processCredits();
		const stored = await storedPerson("42");
		pinUpdatedAt(stored.id);
		trackNameUpdates();

		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [CAST_CREDIT, { ...CAST_CREDIT, name: "Ann Other", popularity: 8.5 }],
			crew: [CREW_CREDIT],
		});

		const person = await storedPerson("42");
		expect(person.name).toBe("Ann Example");
		expect(person.popularity).toBe(2.5);
		expect(person.updatedAt.getTime()).toBe(946_684_800_000);
		expect(nameUpdateCount()).toBe(0);
	});
});

describe("peopleRepository.processMetadataCredits cast and crew rows", () => {
	test("the provider person id and stable key are the literals the cast, crew and image list share", async () => {
		await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		const { personImages: images } = await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [{ ...CAST_CREDIT, profilePath: "/ann.jpg" }],
			crew: [CREW_CREDIT],
		});

		const ann = await storedPerson("42");
		expect(ann.id).toBe("db9698c8-a421-5794-b31f-714c83f286bf");
		expect(ann.stableKey).toBe("v1:provider:person:746d6462:3432");
		const ben = await storedPerson("77");
		expect(ben.id).toBe("d4a006d1-8031-5bb3-a4f5-6fc21121f929");
		expect(ben.stableKey).toBe("v1:provider:person:746d6462:3737");
		expect(await storedCastRows()).toEqual([
			{ metadataId: "title-1", personId: "db9698c8-a421-5794-b31f-714c83f286bf", role: "Actor", character: "Hero", sortOrder: 0 },
		]);
		expect(await storedCrewRows()).toEqual([
			{ metadataId: "title-1", personId: "d4a006d1-8031-5bb3-a4f5-6fc21121f929", job: "Director", department: "Directing" },
		]);
		expect(images).toEqual([{ personId: "db9698c8-a421-5794-b31f-714c83f286bf", url: "/ann.jpg" }]);
	});

	test("a padded external id resolves to the same literal provider person as the unpadded id", async () => {
		await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [{ ...CAST_CREDIT, id: " 42 ", name: "  Ann Example  " }],
		});

		const ann = await storedPerson("42");
		expect(ann.id).toBe("db9698c8-a421-5794-b31f-714c83f286bf");
		expect(ann.name).toBe("Ann Example");
		expect(ann.providerExternalId).toBe("42");
		expect(await storedCastRows()).toEqual([
			{ metadataId: "title-1", personId: "db9698c8-a421-5794-b31f-714c83f286bf", role: "Actor", character: "Hero", sortOrder: 0 },
		]);
	});

	test("a new role for the same person replaces the stored cast row and keeps one person", async () => {
		await processCredits();

		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [{ ...CAST_CREDIT, role: "Cameo", character: "Old Man", order: 5 }],
			crew: [CREW_CREDIT],
		});

		expect(await storedCastRows()).toEqual([
			{ metadataId: "title-1", personId: "db9698c8-a421-5794-b31f-714c83f286bf", role: "Cameo", character: "Old Man", sortOrder: 5 },
		]);
		expect(await selectPeople(client())).toHaveLength(2);
	});

	test("a cast credit supplied after its role was removed stores the remaining roles only", async () => {
		await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });
		const bobCast = { ...CAST_CREDIT, id: "43", name: "Bob Example", character: "Sidekick", order: 1 };
		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [CAST_CREDIT, bobCast],
			crew: [CREW_CREDIT],
		});

		await peopleRepository.processMetadataCredits({ metadataId: "title-1", providerName: "tmdb", cast: [CAST_CREDIT], crew: [] });

		expect(await storedCastRows()).toEqual([
			{ metadataId: "title-1", personId: "db9698c8-a421-5794-b31f-714c83f286bf", role: "Actor", character: "Hero", sortOrder: 0 },
		]);
		expect(await storedCrewRows()).toEqual([]);
		expect(await selectPeople(client())).toHaveLength(3);
	});

	test("a duplicate cast credit leaves the last entry's row and the profiled entry's person", async () => {
		await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		const { personImages: images } = await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [CAST_CREDIT, { ...CAST_CREDIT, name: "Ann Other", character: "Villain", order: 3, profilePath: "/ann2.jpg" }, CAST_CREDIT],
			crew: [CREW_CREDIT, { ...CREW_CREDIT, department: "Production" }],
		});

		const ann = await storedPerson("42");
		expect(ann.name).toBe("Ann Other");
		expect(await storedCastRows()).toEqual([
			{ metadataId: "title-1", personId: "db9698c8-a421-5794-b31f-714c83f286bf", role: "Actor", character: "Hero", sortOrder: 0 },
		]);
		expect(await storedCrewRows()).toEqual([
			{ metadataId: "title-1", personId: "d4a006d1-8031-5bb3-a4f5-6fc21121f929", job: "Director", department: "Production" },
		]);
		expect(images).toEqual([{ personId: "db9698c8-a421-5794-b31f-714c83f286bf", url: "/ann2.jpg" }]);
	});
});

describe("peopleRepository.processMetadataCredits blank and upgraded credits", () => {
	test("credits with blank ids or names store no people, rows or images", async () => {
		await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		const { castChanged, personImages: images } = await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [
				{ ...CAST_CREDIT, id: "   " },
				{ ...CAST_CREDIT, name: "   " },
			],
			crew: [{ ...CREW_CREDIT, id: "" }],
		});

		expect(await selectPeople(client())).toHaveLength(0);
		expect(await storedCastRows()).toEqual([]);
		expect(await storedCrewRows()).toEqual([]);
		expect(images).toEqual([]);
		expect(castChanged).toBe(false);
	});

	test("a title with empty cast and crew stores no people, rows or images", async () => {
		await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		const { castChanged, personImages: images } = await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [],
			crew: [],
		});

		expect(await selectPeople(client())).toHaveLength(0);
		expect(await storedCastRows()).toEqual([]);
		expect(await storedCrewRows()).toEqual([]);
		expect(images).toEqual([]);
		expect(castChanged).toBe(false);
	});

	test("a crew profile path upgrades the cast person to the crew credit's fields and image", async () => {
		await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		const { personImages: images } = await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [CAST_CREDIT],
			crew: [
				{
					id: "42",
					name: "Ann Crew",
					job: "Director",
					department: "Directing",
					popularity: 7.5,
					gender: "other",
					profilePath: "/ann-crew.jpg",
				},
			],
		});

		const ann = await storedPerson("42");
		expect(ann.name).toBe("Ann Crew");
		expect(ann.popularity).toBe(7.5);
		expect(ann.gender).toBe("other");
		expect(await storedCastRows()).toEqual([
			{ metadataId: "title-1", personId: "db9698c8-a421-5794-b31f-714c83f286bf", role: "Actor", character: "Hero", sortOrder: 0 },
		]);
		expect(await storedCrewRows()).toEqual([
			{ metadataId: "title-1", personId: "db9698c8-a421-5794-b31f-714c83f286bf", job: "Director", department: "Directing" },
		]);
		expect(images).toEqual([{ personId: "db9698c8-a421-5794-b31f-714c83f286bf", url: "/ann-crew.jpg" }]);
	});

	test("an upgraded profile image keeps the person's first-seen position in the image list", async () => {
		await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });
		const benCast = { id: "77", name: "Ben Example", role: "Actor", character: "Sidekick", order: 1, profilePath: "/ben.jpg" };

		const { personImages: images } = await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [CAST_CREDIT, benCast, { ...CAST_CREDIT, name: "Ann Other", character: "Villain", order: 3, profilePath: "/ann2.jpg" }],
		});

		const ann = await storedPerson("42");
		expect(ann.name).toBe("Ann Other");
		expect(images).toEqual([
			{ personId: "db9698c8-a421-5794-b31f-714c83f286bf", url: "/ann2.jpg" },
			{ personId: "d4a006d1-8031-5bb3-a4f5-6fc21121f929", url: "/ben.jpg" },
		]);
	});
});

describe("peopleRepository.processMetadataCredits provider identity", () => {
	test("the same external id under two providers stores two literal provider persons", async () => {
		await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });
		await insertMetadata(client(), { id: "title-2", stableKey: "title-2", title: "Other Title", type: "movie", releaseDate: "2021-01-01" });

		await peopleRepository.processMetadataCredits({ metadataId: "title-1", providerName: "tmdb", cast: [CAST_CREDIT] });
		await peopleRepository.processMetadataCredits({ metadataId: "title-2", providerName: "imdb", cast: [CAST_CREDIT] });

		const people = await selectPeople(client());
		expect(people).toHaveLength(2);
		expect(people.find((person) => person.providerName === "tmdb")?.id).toBe("db9698c8-a421-5794-b31f-714c83f286bf");
		expect(people.find((person) => person.providerName === "tmdb")?.stableKey).toBe("v1:provider:person:746d6462:3432");
		expect(people.find((person) => person.providerName === "imdb")?.id).toBe("8d1652c1-40fb-5b60-94ba-2281ad517d9c");
		expect(people.find((person) => person.providerName === "imdb")?.stableKey).toBe("v1:provider:person:696d6462:3432");
		expect(await storedCastRows()).toEqual([
			{ metadataId: "title-2", personId: "8d1652c1-40fb-5b60-94ba-2281ad517d9c", role: "Actor", character: "Hero", sortOrder: 0 },
			{ metadataId: "title-1", personId: "db9698c8-a421-5794-b31f-714c83f286bf", role: "Actor", character: "Hero", sortOrder: 0 },
		]);
	});
});

describe("peopleRepository.processMetadataCredits unchanged sets", () => {
	test("an unchanged cast and crew set in a different order leaves the stored rows unrewritten", async () => {
		await insertMetadata(client(), { id: "title-1", stableKey: "title-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });
		const bobCast = { ...CAST_CREDIT, id: "43", name: "Bob Example", character: "Sidekick", order: 1 };
		const wandaCrew = { ...CREW_CREDIT, id: "78", name: "Wanda Example", job: "Writer", department: "Writing" };
		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [CAST_CREDIT, bobCast],
			crew: [CREW_CREDIT, wandaCrew],
		});
		sqlite().run(
			"CREATE TABLE cast_crew_rewrites (cast_dels INTEGER NOT NULL, cast_inss INTEGER NOT NULL, crew_dels INTEGER NOT NULL, crew_inss INTEGER NOT NULL)",
		);
		sqlite().run("INSERT INTO cast_crew_rewrites VALUES (0, 0, 0, 0)");
		sqlite().run(
			"CREATE TRIGGER cast_del_track AFTER DELETE ON metadata_cast BEGIN UPDATE cast_crew_rewrites SET cast_dels = cast_dels + 1; END",
		);
		sqlite().run(
			"CREATE TRIGGER cast_ins_track AFTER INSERT ON metadata_cast BEGIN UPDATE cast_crew_rewrites SET cast_inss = cast_inss + 1; END",
		);
		sqlite().run(
			"CREATE TRIGGER crew_del_track AFTER DELETE ON metadata_crew BEGIN UPDATE cast_crew_rewrites SET crew_dels = crew_dels + 1; END",
		);
		sqlite().run(
			"CREATE TRIGGER crew_ins_track AFTER INSERT ON metadata_crew BEGIN UPDATE cast_crew_rewrites SET crew_inss = crew_inss + 1; END",
		);

		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [bobCast, CAST_CREDIT],
			crew: [wandaCrew, CREW_CREDIT],
		});

		const counts = () => {
			const [row] = sqlite()
				.query<{ cast_dels: number; cast_inss: number; crew_dels: number; crew_inss: number }, []>(
					"SELECT cast_dels, cast_inss, crew_dels, crew_inss FROM cast_crew_rewrites",
				)
				.all();
			if (!row) throw new Error("Expected the cast/crew rewrite counter row");

			return row;
		};
		expect(counts()).toEqual({ cast_dels: 0, cast_inss: 0, crew_dels: 0, crew_inss: 0 });

		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [{ ...CAST_CREDIT, character: "Heroine" }, bobCast],
			crew: [CREW_CREDIT, wandaCrew],
		});

		expect(counts()).toEqual({ cast_dels: 2, cast_inss: 2, crew_dels: 0, crew_inss: 0 });
		expect(await storedCastRows()).toEqual([
			{ metadataId: "title-1", personId: "1aff6064-f2f3-52de-89ae-37037ecb63f2", role: "Actor", character: "Sidekick", sortOrder: 1 },
			{ metadataId: "title-1", personId: "db9698c8-a421-5794-b31f-714c83f286bf", role: "Actor", character: "Heroine", sortOrder: 0 },
		]);
	});

	test("a crew job change replaces the stored crew row for the same person", async () => {
		await processCredits();

		await peopleRepository.processMetadataCredits({
			metadataId: "title-1",
			providerName: "tmdb",
			cast: [CAST_CREDIT],
			crew: [{ ...CREW_CREDIT, job: "Producer", department: "Production" }],
		});

		expect(await storedCrewRows()).toEqual([
			{ metadataId: "title-1", personId: "d4a006d1-8031-5bb3-a4f5-6fc21121f929", job: "Producer", department: "Production" },
		]);
	});
});

describe("peopleRepository.processMetadataCredits local people", () => {
	test("a local person has no provider name or external id", async () => {
		await insertPeople(client(), { id: "local-1", stableKey: "person:local", name: "Local Person" });

		const [person] = await selectPeople(client());

		expect(person?.providerName).toBeNull();
		expect(person?.providerExternalId).toBeNull();
	});
});

async function seedAnnAndBob(): Promise<void> {
	await client().insert(schema.images).values({ id: "img-1", stableKey: "img-1", localPath: "/img/ann.jpg", contentType: "image/jpeg" });
	await insertPeople(client(), [
		{ id: "p-1", stableKey: "person:ann", name: "Ann", imageId: "img-1" },
		{ id: "p-2", stableKey: "person:bob", name: "Bob" },
	]);
}

describe("peopleRepository image gate", () => {
	test("a page loads the image by default", async () => {
		await seedAnnAndBob();

		const page = await peopleRepository.findPage({ limit: 10 });
		const ann = page.data.find((row) => row.id === "p-1");
		const bob = page.data.find((row) => row.id === "p-2");

		expect(ann?.image?.id).toBe("img-1");
		expect(ann?.image?.localPath).toBe("/img/ann.jpg");
		expect(bob?.image).toBeNull();
	});

	test("a page with the image gate off answers image null for a person with an image", async () => {
		await seedAnnAndBob();

		const page = await peopleRepository.findPage({ limit: 10 }, { includeImage: false });
		const ann = page.data.find((row) => row.id === "p-1");

		expect(ann?.imageId).toBe("img-1");
		expect(ann?.image).toBeNull();
	});

	test("a page with the image gate on loads the image", async () => {
		await seedAnnAndBob();

		const page = await peopleRepository.findPage({ limit: 10 }, { includeImage: true });
		const ann = page.data.find((row) => row.id === "p-1");

		expect(ann?.image?.id).toBe("img-1");
		expect(ann?.image?.contentType).toBe("image/jpeg");
	});

	test("a page without the image field answers only the named fields", async () => {
		await seedAnnAndBob();

		const page = await peopleRepository.findPage({ limit: 10, fields: "id,name" });
		const ann = page.data.find((row) => row.id === "p-1");

		expect(
			Object.keys(ann ?? {})
				.toSorted()
				.join(","),
		).toBe("id,name");
		expect(ann?.name).toBe("Ann");
	});

	test("a page with fields naming the image and the gate off answers image null", async () => {
		await seedAnnAndBob();

		const page = await peopleRepository.findPage({ limit: 10, fields: "id,image" }, { includeImage: false });
		const ann = page.data.find((row) => row.id === "p-1");

		expect(
			Object.keys(ann ?? {})
				.toSorted()
				.join(","),
		).toBe("id,image");
		expect(ann?.image).toBeNull();
	});

	test("a person read loads the image by default", async () => {
		await seedAnnAndBob();

		const person = await peopleRepository.findByPrimaryId({ primaryId: "p-1", fields: parseFields({}) });

		expect(person?.image?.id).toBe("img-1");
		expect(person?.image?.localPath).toBe("/img/ann.jpg");
	});

	test("a person read with the image gate off answers image null", async () => {
		await seedAnnAndBob();

		const person = await peopleRepository.findByPrimaryId({
			primaryId: "p-1",
			fields: parseFields({ fields: "id,name,image" }),
			includeImage: false,
		});

		expect(
			Object.keys(person ?? {})
				.toSorted()
				.join(","),
		).toBe("id,image,name");
		expect(person?.image).toBeNull();
	});

	test("a person without an image answers image null with the gate on", async () => {
		await seedAnnAndBob();

		const person = await peopleRepository.findByPrimaryId({
			primaryId: "p-2",
			fields: parseFields({ fields: "id,name,image" }),
			includeImage: true,
		});

		expect(person?.image).toBeNull();
	});

	test("a missing person answers undefined with the image gate on", async () => {
		await seedAnnAndBob();

		const person = await peopleRepository.findByPrimaryId({
			primaryId: "p-missing",
			fields: parseFields({}),
			includeImage: true,
		});

		expect(person).toBeUndefined();
	});
});

describe("peopleRepository cursor pages", () => {
	test("a cursor page answers the next person with its cursor and hasMore", async () => {
		await seedAnnAndBob();
		await client().insert(schema.images).values({ id: "img-3", stableKey: "img-3", localPath: "/img/cara.jpg", contentType: "image/jpeg" });
		await insertPeople(client(), { id: "p-3", stableKey: "person:cara", name: "Cara", imageId: "img-3" });

		const page = await peopleRepository.findPage({ limit: 1, cursor: "eyJ2IjoxLCJpZCI6InAtMSJ9" });

		expect(page.data.map((row) => row.id)).toEqual(["p-2"]);
		expect(page.data[0]?.image).toBeNull();
		expect(page.hasMore).toBe(true);
		expect(page.nextCursor).toBe("eyJ2IjoxLCJpZCI6InAtMiJ9");

		const lastPage = await peopleRepository.findPage({ limit: 1, cursor: "eyJ2IjoxLCJpZCI6InAtMiJ9" });

		expect(lastPage.data.map((row) => row.id)).toEqual(["p-3"]);
		expect(lastPage.data[0]?.image?.id).toBe("img-3");
		expect(lastPage.hasMore).toBe(false);
		expect(lastPage.nextCursor).toBeUndefined();
	});
});
