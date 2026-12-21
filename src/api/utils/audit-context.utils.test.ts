import { describe, expect, test } from "bun:test";

import { actorContext } from "./audit-context.utils";

describe("actorContext", () => {
	test("carries the session user's identity so the audit write needs no account read", () => {
		const context = actorContext({
			user: { id: "user-1", role: "admin", email: "admin@example.com", name: "Admin" },
			session: { id: "session-1" },
			request: new Request("http://localhost/v1/admin/audit"),
		});

		expect(context).toMatchObject({
			actorUserId: "user-1",
			actorEmail: "admin@example.com",
			actorName: "Admin",
			sessionId: "session-1",
		});
		expect(context.permissions).toContain("audit.read");
	});

	test("leaves the identity empty for an anonymous caller", () => {
		const context = actorContext({ user: null, request: new Request("http://localhost/v1/admin/audit") });

		expect(context.actorUserId).toBeUndefined();
		expect(context.actorEmail).toBeUndefined();
		expect(context.actorName).toBeUndefined();
		expect(context.permissions).toEqual([]);
	});
});
