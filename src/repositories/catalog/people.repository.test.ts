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
