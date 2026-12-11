import { describe, expect, it } from "bun:test";
import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import { seededRandom } from "../../../tests/helpers/random.helper";
import { chunk, groupBy, toMap, unique } from "./array.utils";

describe("array.utils", () => {
	describe("unique", () => {
		it("deduplicates raw array without selector", () => {
			expect(unique([1, 2, 2, 3, 1])).toEqual([1, 2, 3]);
			expect(unique(["a", "b", "a"])).toEqual(["a", "b"]);
			expect(unique([])).toEqual([]);
		});

		it("deduplicates with key selector", () => {
			const items = [
				{ id: "a", x: 1 },
				{ id: "b", x: 2 },
				{ id: "a", x: 3 },
			];
			expect(unique(items, (i) => i.id)).toEqual(["a", "b"]);
		});

		it("returns empty for empty input with key selector", () => {
			expect(unique([], (i: { id: string }) => i.id)).toEqual([]);
		});

		it("preserves first occurrence order", () => {
			const items = [{ id: "c" }, { id: "a" }, { id: "b" }, { id: "a" }];
			expect(unique(items, (i) => i.id)).toEqual(["c", "a", "b"]);
		});
	});

	describe("toMap", () => {
		it("builds a map by key selector", () => {
			const items = [
				{ id: "a", name: "Alice" },
				{ id: "b", name: "Bob" },
			];
			const m = toMap(items, (i) => i.id);
			expect(m.get("a")).toEqual({ id: "a", name: "Alice" });
			expect(m.size).toBe(2);
		});

		it("applies value selector", () => {
			const items = [
				{ id: "a", name: "Alice" },
				{ id: "b", name: "Bob" },
			];
			const m = toMap(
				items,
				(i) => i.id,
				(i) => i.name,
			);
			expect(m.get("a")).toBe("Alice");
		});

		it("toMap returns an empty map for an empty list", () => {
			const m = toMap([], (i: { id: string }) => i.id);
			expect(m.size).toBe(0);
		});

		it("last duplicate key wins", () => {
			const items = [
				{ id: "a", name: "Alice" },
				{ id: "a", name: "Alicia" },
			];
			const m = toMap(items, (i) => i.id);
			expect(m.get("a")).toEqual({ id: "a", name: "Alicia" });
		});
	});

	describe("chunk", () => {
		it("chunks an array into equal batches", () => {
			const items = [1, 2, 3, 4, 5, 6];
			expect(chunk(items, 2)).toEqual([
				[1, 2],
				[3, 4],
				[5, 6],
			]);
		});

		it("chunk keeps the short final chunk when items do not divide evenly", () => {
			const items = [1, 2, 3, 4, 5];
			expect(chunk(items, 2)).toEqual([[1, 2], [3, 4], [5]]);
		});

		it("returns an empty array when given an empty input", () => {
			expect(chunk([], 3)).toEqual([]);
		});

		it("returns the entire array when chunk size is larger than length", () => {
			expect(chunk([1, 2], 5)).toEqual([[1, 2]]);
		});
	});

	describe("groupBy", () => {
		it("groups items by selected key", () => {
			const items = [
				{ id: "1", role: "admin" },
				{ id: "2", role: "user" },
				{ id: "3", role: "admin" },
			];
			const grouped = groupBy(items, (item) => item.role);
			expect(grouped.get("admin")).toEqual([
				{ id: "1", role: "admin" },
				{ id: "3", role: "admin" },
			]);
			expect(grouped.get("user")).toEqual([{ id: "2", role: "user" }]);
		});

		it("omits items where key is null or undefined", () => {
			const items = [
				{ id: "1", parentId: "p1" },
				{ id: "2", parentId: null },
				{ id: "3", parentId: undefined },
				{ id: "4", parentId: "p1" },
			];
			const grouped = groupBy(items, (item) => item.parentId);
			expect(grouped.size).toBe(1);
			expect(grouped.get("p1")).toEqual([
				{ id: "1", parentId: "p1" },
				{ id: "4", parentId: "p1" },
			]);
		});

		it("groupBy returns no groups for an empty list", () => {
			const grouped = groupBy([], (item: { id: string }) => item.id);
			expect(grouped.size).toBe(0);
		});

		it("maps values using optional valueSelector", () => {
			const items = [
				{ category: "fruit", name: "apple" },
				{ category: "vegetable", name: "carrot" },
				{ category: "fruit", name: "banana" },
			];
			const grouped = groupBy(
				items,
				(item) => item.category,
				(item) => item.name,
			);
			expect(grouped.get("fruit")).toEqual(["apple", "banana"]);
			expect(grouped.get("vegetable")).toEqual(["carrot"]);
		});
	});
});

describe("chunk property over generated arrays", () => {
	it("flattens back to the original with no empty or oversized part", () => {
		const random = seededRandom(0x43484f4e);

		for (let caseIndex = 0; caseIndex < 100; caseIndex++) {
			const length = Math.floor(random() * 41);
			const size = 1 + Math.floor(random() * 9);
			const items = Array.from({ length }, () => Math.floor(random() * 20) - 10);
			const parts = chunk(items, size);

			expect(parts.flat()).toEqual(items);
			expect(parts.every((part) => part.length > 0 && part.length <= size)).toBe(true);
		}
	});
});

it("chunking never loses or reorders an item and only the last chunk may be short", () => {
	checkProperty(
		custom((random) => ({
			items: Array.from({ length: Math.floor(random() * 50) }, (_, index) => index),
			size: 1 + Math.floor(random() * 10),
		})),
		({ items, size }) => {
			const chunks = chunk(items, size);

			expect(chunks.flat()).toEqual(items);
			for (const [index, part] of chunks.entries()) {
				if (index < chunks.length - 1) expect(part.length).toBe(size);
				else expect(part.length).toBeGreaterThan(0);
				expect(part.length).toBeLessThanOrEqual(size);
			}
			expect(chunks.length).toBe(Math.ceil(items.length / size));
		},
		{ runs: 200, seed: 0x4348554e },
	);
});

it("a non-positive or fractional chunk size is refused instead of hanging", () => {
	expect(() => chunk([1, 2], 0)).toThrow(RangeError);
	expect(() => chunk([1, 2], -1)).toThrow(RangeError);
	expect(() => chunk([1, 2], 1.5)).toThrow(RangeError);
});
