import { expect, test } from "bun:test";

import {
	currentLogContext,
	currentLogContextMeta,
	runWithLogContext,
	updateLogContextIdentity,
	updateLogContextRequestId,
} from "./log-context.utils";

test("one request context yields one record, reused by every log line", () => {
	runWithLogContext({ requestId: "req-1" }, () => {
		const first = currentLogContextMeta();
		const second = currentLogContextMeta();

		expect(second).toBe(first);
	});
});

test("recording the authenticated identity refreshes the record", () => {
	runWithLogContext({ requestId: "req-1" }, () => {
		const before = currentLogContextMeta();
		expect(before).toEqual({ requestId: "req-1" });

		updateLogContextIdentity({ userId: "user-1", profileId: "profile-1" });
		const after = currentLogContextMeta();

		expect(after).toEqual({ requestId: "req-1", userId: "user-1", profileId: "profile-1" });
		expect(after).not.toBe(before);
	});
});

test("replacing the request id refreshes the record", () => {
	runWithLogContext({ requestId: "generated-id" }, () => {
		expect(currentLogContextMeta()).toEqual({ requestId: "generated-id" });

		updateLogContextRequestId("accepted-client-id");

		expect(currentLogContextMeta()).toEqual({ requestId: "accepted-client-id" });
	});
});

test("outside a request there is no record", () => {
	expect(currentLogContext()).toBeUndefined();
	expect(currentLogContextMeta()).toBeUndefined();
});
