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
