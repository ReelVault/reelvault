import { describe, expect, test } from "bun:test";
import { DAY } from "@/config/server/server.constants";
import { insertSessions, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { authorizeRealtimeConnection } from "./realtime-connection.authorizer";

const db = useTestDatabase();

async function seed(options: { banned?: boolean; banExpires?: Date; sessionExpiresAt: Date }): Promise<void> {
	await insertUsers(db.client(), {
		id: "user-1",
		name: "Ann",
		email: "ann@example.com",
		emailVerified: true,
		banned: options.banned ?? false,
		...(options.banExpires ? { banExpires: options.banExpires } : {}),
	});
	await insertSessions(db.client(), { id: "session-1", userId: "user-1", token: "token-1", expiresAt: options.sessionExpiresAt });
}

const socket = { userId: "user-1", sessionId: "session-1", apiKeyId: null };

describe("authorizeRealtimeConnection", () => {
	test("keeps a socket whose session is valid and whose account is in good standing", async () => {
		await seed({ sessionExpiresAt: new Date(Date.now() + DAY) });

		expect(await authorizeRealtimeConnection(socket)).toBe("ok");
	});

	test("asks a socket to reauthenticate once its session has expired", async () => {
		await seed({ sessionExpiresAt: new Date(Date.now() - 1000) });

		expect(await authorizeRealtimeConnection(socket)).toBe("reauthenticate");
	});

	test("revokes a socket whose account was banned after the handshake", async () => {
		await seed({ banned: true, sessionExpiresAt: new Date(Date.now() + DAY) });

		expect(await authorizeRealtimeConnection(socket)).toBe("revoked");
	});

	test("keeps a socket whose timed ban has already ended", async () => {
		await seed({ banned: true, banExpires: new Date(Date.now() - 1000), sessionExpiresAt: new Date(Date.now() + DAY) });

		expect(await authorizeRealtimeConnection(socket)).toBe("ok");
	});
});
