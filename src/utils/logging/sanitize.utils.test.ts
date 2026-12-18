import { describe, expect, test } from "bun:test";
import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import { sanitizeLogValue } from "./sanitize.utils";

describe("sanitizeLogValue", () => {
	test("does not log a password nested nine levels deep", () => {
		const payload = { a: { b: { c: { d: { e: { f: { g: { h: { password: "hunter2" } } } } } } } } };

		const sanitized: unknown = sanitizeLogValue(payload);

		expect(sanitized).toEqual({ a: { b: { c: { d: { e: { f: { g: { h: "[MaxDepth]" } } } } } } } });
	});

	const keyCases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
		[{ pin: "1234" }, { pin: "[REDACTED]" }],
		[{ profilePin: "1234" }, { profilePin: "[REDACTED]" }],
		[{ pin_hash: "abc" }, { pin_hash: "[REDACTED]" }],
		[{ passphrase: "open sesame" }, { passphrase: "[REDACTED]" }],
		[{ credential: "abc" }, { credential: "[REDACTED]" }],
		[{ privateKey: "abc" }, { privateKey: "[REDACTED]" }],
		[{ nested: { newPin: "1234" } }, { nested: { newPin: "[REDACTED]" } }],
		[{ mapping: "a->b" }, { mapping: "a->b" }],
		[{ spinner: 3 }, { spinner: 3 }],
	];
	test.each(keyCases)("redacts a credential-shaped key but keeps an ordinary word readable", (input, expected) => {
		expect(sanitizeLogValue(input)).toEqual(expected);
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
