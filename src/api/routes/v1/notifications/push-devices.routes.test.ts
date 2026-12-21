import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";

import { seedTwoAccounts } from "../../../../../tests/helpers/accounts.fixture";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertSessions, selectPushDevices } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { pushDevicesRoutes } from "./notifications.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(pushDevicesRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

beforeEach(async () => {
	systemSettingsStore.setRuntimeValue("notifications.pushEnabled", true);
	stubs.push(stubSignedInSession("user-1"));
	await seedTwoAccounts(client());
	await insertSessions(client(), {
		id: "user-1-session",
		userId: "user-1",
		token: "token-1",
		expiresAt: new Date("2099-01-02T03:04:05.000Z"),
	});
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

test("registering a push device binds it to the signed-in session", async () => {
	const response = await app.handle(
		new Request("http://localhost/me/push-devices", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ platform: "android", token: "ExponentPushToken[device-a]" }),
		}),
	);

	expect(response.status).toBe(200);
	expect((await selectPushDevices(client())).map((row) => row.sessionId)).toEqual(["user-1-session"]);
});
