import { describe, expect, test } from "bun:test";
import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import { sanitizeLogValue } from "./sanitize.utils";

describe("sanitizeLogValue", () => {
	test("does not log a password nested nine levels deep", () => {
		const payload = { a: { b: { c: { d: { e: { f: { g: { h: { password: "hunter2" } } } } } } } } };

		const sanitized: unknown = sanitizeLogValue(payload);

		expect(sanitized).toEqual({ a: { b: { c: { d: { e: { f: { g: { h: "[MaxDepth]" } } } } } } } });
	});
});

test("no secret survives sanitization at any depth or container shape", () => {
	checkProperty(
		custom((random) => {
			const depth = 1 + Math.floor(random() * 16);
			const secret = `hunter2-${Math.floor(random() * 1_000_000)}`;
			let value: unknown = random() < 0.5 ? { password: secret } : [`token=${secret}`];

			for (let level = 0; level < depth; level++) {
				value = random() < 0.5 ? { [`level-${level}`]: value } : [value];
			}

			return { value, secret };
		}),
		({ value, secret }) => {
			const sanitized: unknown = sanitizeLogValue(value);
			const serialized = JSON.stringify(sanitized) ?? "";

			expect(serialized).not.toContain(secret);
		},
		{ runs: 300, seed: 0x53414e49 },
	);
});
