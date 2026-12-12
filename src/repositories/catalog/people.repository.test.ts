import { describe, expect, test } from "bun:test";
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
