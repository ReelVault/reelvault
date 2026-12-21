import { describe, expect, test } from "bun:test";

import { deepFreeze } from "./plugin.object.utils";

interface CyclicNode {
	name: string;
	self?: CyclicNode;
}

describe("deepFreeze", () => {
	test("freezes a cyclic graph once and returns it", () => {
		const cyclic: CyclicNode = { name: "cycle" };
		cyclic.self = cyclic;

		const frozen = deepFreeze(cyclic);

		expect(frozen.name).toBe("cycle");
		expect(frozen.self).toBe(frozen);
		expect(Object.isFrozen(frozen)).toBeTrue();
		expect(Object.isFrozen(frozen.self)).toBeTrue();
	});

	test("freezes every level of a nested candidate", () => {
		const nested = { title: "Example", identity: { providerId: "tmdb", tags: ["a", "b"] } };

		const frozen = deepFreeze(nested);

		expect(frozen).toEqual({ title: "Example", identity: { providerId: "tmdb", tags: ["a", "b"] } });
		expect(Object.isFrozen(frozen)).toBeTrue();
		expect(Object.isFrozen(frozen.identity)).toBeTrue();
		expect(Object.isFrozen(frozen.identity.tags)).toBeTrue();
	});
});
