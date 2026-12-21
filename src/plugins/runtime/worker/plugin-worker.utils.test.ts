import { describe, expect, test } from "bun:test";

import {
	decodePluginWorkerValue,
	encodePluginWorkerValue,
	restorePluginWorkerResponse,
	serializePluginWorkerResponse,
} from "./plugin-worker.utils";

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

describe("encodePluginWorkerValue copy-on-change", () => {
	test("returns an unchanged value by identity instead of a copy", () => {
		const value = { rows: [1, 2, { title: "x" }], nested: { flag: true } };

		expect(encodePluginWorkerValue(value, {})).toBe(value);
	});

	test("copies only the branch holding a callback and keeps an unchanged sibling", () => {
		const sibling = { rows: [1, 2] };
		const value = { sibling, handler: () => "ran" };

		const encoded = encodePluginWorkerValue(value, { registerCallback: () => 7 }) as Record<string, unknown>;

		expect(encoded).not.toBe(value);
		expect(encoded.sibling).toBe(sibling);
		expect(encoded.handler).toEqual({ __pluginWorkerCallback: 7 });
	});

	test("keeps the entries before a late change in their original order", () => {
		const value = { first: "a", second: [1, 2], third: { handler: () => "ran" } };

		const encoded = encodePluginWorkerValue(value, { registerCallback: () => 1 }) as Record<string, unknown>;

		expect(Object.entries(encoded)).toEqual([
			["first", "a"],
			["second", [1, 2]],
			["third", { handler: { __pluginWorkerCallback: 1 } }],
		]);
	});

	test("copies a frozen container instead of writing to it", () => {
		const data = Object.freeze([1, 2]);
		const frozen = Object.freeze({ data, handler: () => "ran" });

		const encoded = encodePluginWorkerValue(frozen, { registerCallback: () => 2 }) as Record<string, unknown>;

		expect(encoded).not.toBe(frozen);
		expect(encoded.data).toBe(data);
		expect(encoded.handler).toEqual({ __pluginWorkerCallback: 2 });
	});

	test("reads an enumerable getter once per property", () => {
		let reads = 0;
		const value = {
			get computed() {
				reads += 1;

				return "value";
			},
		};

		encodePluginWorkerValue(value, {});

		expect(reads).toBe(1);
	});

	test("encodes a callback inside a cycle and hands the cycle back as it was", () => {
		const root: Record<string, unknown> = { handler: () => "ran" };
		root.self = root;

		const encoded = encodePluginWorkerValue(root, { registerCallback: () => 3 }) as Record<string, unknown>;

		expect(encoded.handler).toEqual({ __pluginWorkerCallback: 3 });
		expect(encoded.self).toBe(root);
	});
});

describe("serializePluginWorkerResponse", () => {
	test("hands the body buffer over for transfer and restores the Response from it", async () => {
		const response = new Response("payload", {
			status: 201,
			statusText: "Created",
			headers: { "x-parity": "yes", "content-type": "text/plain" },
		});

		const { value, transfer } = await serializePluginWorkerResponse(response);
		const body = transfer[0];
		if (!(body instanceof ArrayBuffer)) throw new Error("The body buffer was not offered for transfer");
		expect(body.byteLength).toBe(7);

		// Crossing with the transfer list moves the buffer instead of copying it:
		// the source detaches and the far side still rebuilds the exact Response.
		const crossed = structuredClone(value, { transfer });
		expect(body.byteLength).toBe(0);
		const restored = restorePluginWorkerResponse(crossed) as Response;
		expect(restored.status).toBe(201);
		expect(restored.statusText).toBe("Created");
		expect(restored.headers.get("x-parity")).toBe("yes");
		expect(restored.headers.get("content-type")).toBe("text/plain");
		expect(await restored.text()).toBe("payload");
	});

	test("offers no transfer for a Response without a body", async () => {
		const { transfer } = await serializePluginWorkerResponse(new Response(null, { status: 204 }));

		expect(transfer).toEqual([]);
	});
});

describe("decodePluginWorkerValue copy-on-change", () => {
	test("returns an unchanged value by identity instead of a copy", () => {
		const value = { rows: [1, 2, { title: "x" }] };

		expect(decodePluginWorkerValue(value, {})).toBe(value);
	});

	test("resolves a marker and keeps an unchanged sibling by identity", () => {
		const sibling = [1, 2];
		const handler = () => "resolved";
		const value = { sibling, handler: { __pluginWorkerCallback: 5 } };

		const decoded = decodePluginWorkerValue(value, { resolveCallback: (id) => (id === 5 ? handler : undefined) }) as Record<
			string,
			unknown
		>;

		expect(decoded).not.toBe(value);
		expect(decoded.sibling).toBe(sibling);
		expect(decoded.handler).toBe(handler);
	});

	test("resolves a top-level marker record to the callback itself", () => {
		const handler = () => "resolved";

		expect(decodePluginWorkerValue({ __pluginWorkerCallback: 1 }, { resolveCallback: () => handler })).toBe(handler);
	});

	test("keeps a hole when a later entry resolves", () => {
		const handler = () => "resolved";
		const value: unknown[] = [1];
		value[2] = { __pluginWorkerCallback: 2 };

		const decoded = decodePluginWorkerValue(value, { resolveCallback: () => handler }) as unknown[];

		expect(decoded.length).toBe(3);
		expect(1 in decoded).toBe(false);
		expect(decoded[2]).toBe(handler);
	});
});
