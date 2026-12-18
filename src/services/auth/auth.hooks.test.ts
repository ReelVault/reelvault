import { afterEach, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { insertSessions, insertUsers, selectSessions } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { afterSessionLogin, beforeSessionLogin } from "./auth.hooks";

const db = useTestDatabase();

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

test("a session created without client metadata is backfilled from the request headers", async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertSessions(db.client(), {
		id: "session-1",
		userId: "user-1",
		token: "token-1",
		expiresAt: new Date(Date.now() + 60_000),
	});

	await afterSessionLogin({
		userId: "user-1",
		path: "/two-factor/verify-totp",
		headers: new Headers({ "x-reelvault-client-ip": "203.0.113.9", "user-agent": "ReelVault TV" }),
		sessionId: "session-1",
		ipAddress: "",
		userAgent: "",
	});

	const row = (await selectSessions(db.client())).find((session) => session.id === "session-1");
	expect(row?.ipAddress).toBe("203.0.113.9");
	expect(row?.userAgent).toBe("ReelVault TV");
});

test("refuses a session for an account without TOTP while two-factor enforcement covers it", async () => {
	systemSettingsStore.setRuntimeValue("auth.enforceTwoFactor", false);
	systemSettingsStore.setRuntimeValue("auth.twoFactorMode", "all");
	systemSettingsStore.setRuntimeValue("auth.twoFactorEnrollmentGraceDays", 0);
	await insertUsers(db.client(), {
		id: "user-unenrolled",
		name: "Unenrolled",
		email: "unenrolled@example.com",
		emailVerified: true,
		createdAt: new Date("2020-01-01T00:00:00.000Z"),
	});

	await expect(
		beforeSessionLogin({
			userId: "user-unenrolled",
			path: "/two-factor/verify-totp",
			headers: new Headers(),
		}),
	).rejects.toMatchObject({ category: "forbidden", code: "auth.two_factor_required" });
});

test("allows a session for an enrolled account while two-factor enforcement covers it", async () => {
	systemSettingsStore.setRuntimeValue("auth.enforceTwoFactor", false);
	systemSettingsStore.setRuntimeValue("auth.twoFactorMode", "all");
	await insertUsers(db.client(), {
		id: "user-enrolled",
		name: "Enrolled",
		email: "enrolled@example.com",
		emailVerified: true,
		twoFactorEnabled: true,
		createdAt: new Date("2020-01-01T00:00:00.000Z"),
	});

	await expect(
		beforeSessionLogin({
			userId: "user-enrolled",
			path: "/two-factor/verify-totp",
			headers: new Headers(),
		}),
	).resolves.toBeUndefined();
});
