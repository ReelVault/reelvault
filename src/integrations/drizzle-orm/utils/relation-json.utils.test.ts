import { describe, expect, test } from "bun:test";

import { parseJsonRelationArray } from "./relation-json.utils";

interface RelationTestRow {
	id: string;
	label: string;
	createdAt: Date;
}

const ROW_KEYS: readonly string[] = ["id", "label", "createdAt"];
const NO_REVIVE_KEYS = { booleanKeys: [], dateKeys: ["createdAt"] } as const;
const NUMERIC_KEY = /^\d+$/;

const FIRST_CREATED = new Date("2023-11-14T22:13:20.000Z");
const SECOND_CREATED = new Date("2023-11-14T22:15:00.000Z");
const THIRD_CREATED = new Date("2023-11-14T22:16:40.000Z");

describe("parseJsonRelationArray", () => {
	// The once-per-payload key check is the invariant under test, so the
	// assertion counts the reads Array.every makes on the keys array itself.
	test("checks the required keys once for a homogeneous payload, however many items it carries", () => {
		let keyReads = 0;
		const keys: readonly string[] = new Proxy(["id", "label", "createdAt"], {
			get(target, property, receiver) {
				if (typeof property === "string" && NUMERIC_KEY.test(property)) keyReads += 1;

				return Reflect.get(target, property, receiver);
			},
		});
		const payload = JSON.stringify([
			{ id: "first", label: "One", createdAt: 1700000000 },
			{ id: "second", label: "Two", createdAt: 1700000100 },
			{ id: "third", label: "Three", createdAt: 1700000200 },
		]);

		const items = parseJsonRelationArray<RelationTestRow>(payload, keys, NO_REVIVE_KEYS);

		expect(items.map((item) => item.id)).toEqual(["first", "second", "third"]);
		expect(items.map((item) => item.createdAt)).toEqual([FIRST_CREATED, SECOND_CREATED, THIRD_CREATED]);
		expect(keyReads).toBe(3);
	});

	test("keeps a later item missing a required key, with the missing field undefined and the rest revived", () => {
		const payload = JSON.stringify([
			{ id: "first", label: "One", createdAt: 1700000000 },
			{ id: "truncated", createdAt: 1700000100 },
			{ id: "third", label: "Three", createdAt: 1700000200 },
		]);

		const items = parseJsonRelationArray<RelationTestRow>(payload, ROW_KEYS, NO_REVIVE_KEYS);

		expect(items.map((item) => item.id)).toEqual(["first", "truncated", "third"]);
		expect(items[1]?.label).toBeUndefined();
		expect(items[1]?.createdAt).toEqual(SECOND_CREATED);
	});

	test("drops items ahead of the first well-shaped item, including non-records after it", () => {
		const payload = JSON.stringify([
			42,
			{ id: "truncated", createdAt: 1700000100 },
			{ id: "first", label: "One", createdAt: 1700000000 },
			42,
			{ id: "second", label: "Two", createdAt: 1700000100 },
		]);

		const items = parseJsonRelationArray<RelationTestRow>(payload, ROW_KEYS, NO_REVIVE_KEYS);

		expect(items.map((item) => item.id)).toEqual(["first", "second"]);
		expect(items.map((item) => item.createdAt)).toEqual([FIRST_CREATED, SECOND_CREATED]);
	});

	test("drops a payload where no item carries every required key", () => {
		const payload = JSON.stringify([
			{ id: "first", createdAt: 1700000000 },
			{ id: "second", createdAt: 1700000100 },
		]);

		const items = parseJsonRelationArray<RelationTestRow>(payload, ROW_KEYS, NO_REVIVE_KEYS);

		expect(items).toEqual([]);
	});
});
