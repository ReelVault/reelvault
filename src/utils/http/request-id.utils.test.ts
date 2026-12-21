import { expect, test } from "bun:test";

import { acceptedRequestId, resolveRequestId } from "./request-id.utils";

test("accepts a short log-safe client request id", () => {
	expect(acceptedRequestId("req-123_ABC.4")).toBe("req-123_ABC.4");
});

test("rejects an invalid, oversized or control-character request id", () => {
	expect(acceptedRequestId("bad id")).toBeUndefined();
	expect(acceptedRequestId("line\nbreak")).toBeUndefined();
	expect(acceptedRequestId("a".repeat(65))).toBeUndefined();
	expect(acceptedRequestId(null)).toBeUndefined();
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("generates a fresh UUID when the client request id is missing or invalid", () => {
	const generated = resolveRequestId("bad id");

	expect(generated).toMatch(UUID_PATTERN);
	expect(resolveRequestId("valid-id")).toBe("valid-id");
});
