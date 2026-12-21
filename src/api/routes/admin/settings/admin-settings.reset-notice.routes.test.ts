import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { env } from "@/config/env.config";
import {
	acknowledgeSettingsResetNotice,
	recordSettingsResetNotice,
	settingsResetNoticePath,
} from "@/services/admin/settings/settings-reset-notice.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminSettingsRoutes } from "./admin-settings.routes";

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminSettingsRoutes);
const stubs: Array<{ restore(): void }> = [];
const headers = { authorization: "Bearer admin" };

beforeEach(async () => {
	clearRateLimitBuckets();
	removeTreeSync(settingsResetNoticePath(env.ROOT_DIR));
	await insertUsers(db.client(), {
		id: "admin-1",
		name: "admin-1",
		email: "admin-1@example.com",
		emailVerified: true,
		role: "admin",
	});
	stubs.push(stubSignedInSession("admin-1", "admin"));
});

afterEach(async () => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	await acknowledgeSettingsResetNotice(env.ROOT_DIR);
});

test("the settings reset notice lists reset keys and disappears after acknowledgement", async () => {
	await recordSettingsResetNotice(["future.setting", "stream.maxSessions"], env.ROOT_DIR);

	const response = await app.handle(new Request("http://localhost/admin/settings/reset-notice", { headers }));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		resetKeys: ["future.setting", "stream.maxSessions"],
		detectedAt: expect.any(String),
	});

	const acknowledged = await app.handle(new Request("http://localhost/admin/settings/reset-notice", { method: "DELETE", headers }));
	expect(acknowledged.status).toBe(200);
	expect(await acknowledged.json()).toEqual({ success: true });

	const afterAck = await app.handle(new Request("http://localhost/admin/settings/reset-notice", { headers }));
	expect(afterAck.status).toBe(404);
});
