import { describe, expect, test } from "bun:test";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { preparedDetailRow } from "./json.reader";
import { applyDetailRelations, emptyRelationData } from "./payload.mapper";

const db = useTestDatabase();

const PERSON_CREATED = new Date("2026-01-02T03:04:05.000Z");
const PERSON_UPDATED = new Date("2026-02-03T04:05:06.000Z");
const IMAGE_CREATED = new Date("2026-03-04T05:06:07.000Z");
const IMAGE_UPDATED = new Date("2026-04-05T06:07:08.000Z");

function seedNestedPayloads(): void {
	const sqlite = db.sqlite();
	const now = Math.floor(Date.now() / 1000);
	sqlite.run(
		"INSERT INTO metadata (id, stable_key, title, type, release_date, created_at, updated_at) VALUES ('m-detail','m-detail','Title','movie','2020-01-01',?,?)",
		[now, now],
	);
	sqlite.run("INSERT INTO people (id, stable_key, name, created_at, updated_at) VALUES ('p-lead','p-lead','Lead',?,?)", [
		PERSON_CREATED.getTime() / 1000,
		PERSON_UPDATED.getTime() / 1000,
	]);
	sqlite.run("INSERT INTO metadata_cast (metadata_id, person_id, role, sort_order) VALUES ('m-detail','p-lead','Lead',0)");
	sqlite.run("INSERT INTO metadata_crew (metadata_id, person_id, job, department) VALUES ('m-detail','p-lead','Director','Directing')");
	sqlite.run(
		"INSERT INTO images (id, stable_key, local_path, content_type, created_at, updated_at) VALUES ('img-1','img-1','/images/1.webp','image/webp',?,?)",
		[IMAGE_CREATED.getTime() / 1000, IMAGE_UPDATED.getTime() / 1000],
	);
	sqlite.run("INSERT INTO metadata_images (metadata_id, image_id, image_type) VALUES ('m-detail','img-1','poster')");
}

function loadStoredRelations() {
	const row = preparedDetailRow(db.client()).get({ id: "m-detail" });
	if (!row) throw new Error("seeded detail row not found");

	const relations = emptyRelationData();
	applyDetailRelations(relations, row);

	return relations;
}

describe("nested relation payload timestamps", () => {
	test("a stored detail row revives the nested person and image timestamps into the dates written", () => {
		seedNestedPayloads();

		const relations = loadStoredRelations();

		expect(relations.cast[0]?.data?.createdAt).toEqual(PERSON_CREATED);
		expect(relations.cast[0]?.data?.updatedAt).toEqual(PERSON_UPDATED);
		expect(relations.crew[0]?.data?.createdAt).toEqual(PERSON_CREATED);
		expect(relations.crew[0]?.data?.updatedAt).toEqual(PERSON_UPDATED);
		expect(relations.images[0]?.data?.createdAt).toEqual(IMAGE_CREATED);
		expect(relations.images[0]?.data?.updatedAt).toEqual(IMAGE_UPDATED);
	});

	test("revives a truncated nested person only after a well-shaped nested person", () => {
		const fullPerson = {
			id: "p-full",
			stableKey: "p-full",
			imageId: null,
			name: "Full Person",
			biography: null,
			gender: null,
			birthday: null,
			knownCredits: null,
			popularity: 0,
			providerName: null,
			providerExternalId: null,
			createdAt: 1700000100,
			updatedAt: 1700000100,
		};
		const relations = emptyRelationData();
		applyDetailRelations(relations, {
			collections: "[]",
			companies: "[]",
			genres: "[]",
			keywords: "[]",
			cast: "[]",
			crew: JSON.stringify([
				{ job: "Ahead", department: "Directing", data: { id: "p-ahead", createdAt: 1700000000, updatedAt: 1700000000 } },
				{ job: "Full", department: "Directing", data: fullPerson },
				{ job: "Truncated", department: "Directing", data: { id: "p-truncated", createdAt: 1700000200, updatedAt: 1700000300 } },
			]),
			images: "[]",
			rating: "[]",
			providers: "[]",
			lockedFields: "[]",
		});

		const aheadCreatedAt: unknown = relations.crew[0]?.data?.createdAt;
		expect(relations.crew.map((item) => item.data?.id)).toEqual(["p-ahead", "p-full", "p-truncated"]);
		expect(aheadCreatedAt).toBe(1700000000);
		expect(relations.crew[1]?.data?.createdAt).toEqual(new Date("2023-11-14T22:15:00.000Z"));
		expect(relations.crew[2]?.data?.name).toBeUndefined();
		expect(relations.crew[2]?.data?.createdAt).toEqual(new Date("2023-11-14T22:16:40.000Z"));
		expect(relations.crew[2]?.data?.updatedAt).toEqual(new Date("2023-11-14T22:18:20.000Z"));
	});
});
