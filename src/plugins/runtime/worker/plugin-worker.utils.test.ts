import { describe, expect, test } from "bun:test";

import { encodePluginWorkerValue } from "./plugin-worker.utils";

describe("encodePluginWorkerValue class instances", () => {
	test("skips an own enumerable accessor instead of running its getter", () => {
		let getterRuns = 0;
		class Resource {
			name = "resource";

			constructor() {
				Object.defineProperty(this, "computed", {
					enumerable: true,
					get: () => {
						getterRuns += 1;

						return "computed";
					},
				});
			}

			describe(): string {
				return this.name;
			}
		}

		const encoded = encodePluginWorkerValue(new Resource(), { registerCallback: () => 7 }) as Record<string, unknown>;

		expect(getterRuns).toBe(0);
		expect(Object.keys(encoded)).toEqual(["name", "describe"]);
		expect(encoded.describe).toEqual({ __pluginWorkerCallback: 7 });
	});
});
