import { beforeAll, describe, expect, test } from "bun:test";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";

import { insertUsers, selectSessions } from "../../../tests/helpers/rows.fixture";
import { issueSession } from "./better-auth.session";

const USER_ID = "session-user-1";
const USER_WITH_PROFILE = "session-user-2";

beforeAll(() => {
	databaseFactory.migrate();
});

const client = () => databaseFactory.getClient();

describe("issueSession", () => {
	test("stores the request metadata and returns the stored token with its signature cookie", async () => {
		await insertUsers(client(), { id: USER_ID, name: "Session User", email: "session@example.com", emailVerified: true });

		const issued = await issueSession(USER_ID, null, null, { ipAddress: "192.0.2.5", userAgent: "ReelVaultTest/1.0" });

		const row = (await selectSessions(client())).find((session) => session.userId === USER_ID);
		if (!row) throw new Error("The issued session has no database row");
		expect(issued.sessionId).toBe(row.id);
		expect(issued.signedToken.split(".")[0]).toBe(row.token);
		expect(row.ipAddress).toBe("192.0.2.5");
		expect(row.userAgent).toBe("ReelVaultTest/1.0");
		const cookie = issued.cookies[0] ?? "";
		expect(cookie).toContain(`=${issued.signedToken};`);
		expect(cookie).toContain("HttpOnly");
		expect(issued.cookies).toHaveLength(1);
	});

	test("adds the current-profile and unlock cookies only when a profile is issued", async () => {
		await insertUsers(client(), { id: USER_WITH_PROFILE, name: "Profile User", email: "profile@example.com", emailVerified: true });

		const issued = await issueSession(USER_WITH_PROFILE, "profile-1", "1234");
		const cookies = issued.cookies.join("\n");

		expect(cookies).toContain("current_profile_id=profile-1;");
		expect(cookies).toContain("profile_unlock=");
		const row = (await selectSessions(client())).find((session) => session.userId === USER_WITH_PROFILE);
		if (!row) throw new Error("The issued session has no database row");
		expect(issued.sessionId).toBe(row.id);
	});
});
