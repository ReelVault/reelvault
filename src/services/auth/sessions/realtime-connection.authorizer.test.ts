import { describe, expect, test } from "bun:test";

import { DAY } from "@/config/server/server.constants";

import { checkPropertyAsync, custom } from "../../../../tests/helpers/property.helper";
import { insertSessions, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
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

	test("asks a socket to reauthenticate once its session is idle past the account timeout", async () => {
		await insertUsers(db.client(), {
			id: "user-idle",
			name: "Idle",
			email: "idle@example.com",
			emailVerified: true,
			sessionIdleSeconds: 600,
			sessionLifetimeSeconds: 3_600,
		});
		await insertSessions(db.client(), {
			id: "session-idle",
			userId: "user-idle",
			token: "token-idle",
			createdAt: new Date(Date.now() - 1_200_000),
			updatedAt: new Date(Date.now() - 1_200_000),
			expiresAt: new Date(Date.now() + DAY),
		});

		expect(await authorizeRealtimeConnection({ userId: "user-idle", sessionId: "session-idle", apiKeyId: null })).toBe("reauthenticate");
	});
});

test("the socket verdict is exactly: active ban revokes, else the session decides", async () => {
	let runIndex = 0;

	await checkPropertyAsync(
		custom((random) => {
			const factor = 1 + Math.floor(random() * 3);
			let banOffset: number | undefined;
			if (random() < 0.4) banOffset = undefined;
			else banOffset = (random() < 0.5 ? -1 : 1) * factor * DAY;

			return {
				banned: random() < 0.5,
				banOffset,
				sessionOffset: (random() < 0.5 ? -1 : 1) * factor * DAY,
			};
		}),
		async ({ banned, banOffset, sessionOffset }) => {
			runIndex += 1;
			const userId = `user-${runIndex}`;
			const sessionId = `session-${runIndex}`;
			await insertUsers(db.client(), {
				id: userId,
				name: "Ann",
				email: `ann${runIndex}@example.com`,
				emailVerified: true,
				banned,
				...(banOffset === undefined ? {} : { banExpires: new Date(Date.now() + banOffset) }),
			});
			await insertSessions(db.client(), {
				id: sessionId,
				userId,
				token: `token-${runIndex}`,
				expiresAt: new Date(Date.now() + sessionOffset),
			});

			const activeBan = banned && (banOffset === undefined || banOffset > 0);
			let expected: "revoked" | "ok" | "reauthenticate" = sessionOffset > 0 ? "ok" : "reauthenticate";
			if (activeBan) expected = "revoked";

			expect(await authorizeRealtimeConnection({ userId, sessionId, apiKeyId: null })).toBe(expected);
		},
		{ runs: 30, seed: 0x534f434b },
	);
});
