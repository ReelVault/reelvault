import { afterEach, expect, test } from "bun:test";

import { symmetricEncrypt } from "better-auth/crypto";
import { sleep } from "bun";

import { env } from "@/config/env.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { isRecord } from "@/utils/types/type.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { checkPropertyAsync, custom } from "../../../../tests/helpers/property.helper";
import { insertTwoFactors, insertUsers, selectAdminAuditLogs } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { clearPasswordConfirmations } from "../password/password-confirm.limiter";
import { totpReplayKey, twoFactorService } from "./two-factor.service";

const db = useTestDatabase();

test("keys the used-code cache by digest, never by the code itself", () => {
	// sha256("123456") base64url.
	expect(totpReplayKey("replay-user-1", "123456")).toBe("replay-user-1:jZae727K08KaOmKSgOaGzww_XVqGr_PKEgIMkjrcbJI");
});

const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	systemSettingsStore.clearRuntimeValues();
	clearPasswordConfirmations();
});

test("the shared password-confirmation budget refuses a two-factor disable after ten confirmations", async () => {
	stubs.push(
		stubMethod(betterAuthApi, "getSessionUserId", () => "confirm-budget-user"),
		stubMethod(betterAuthApi, "disableTwoFactor", () => Response.json({ code: "INVALID_PASSWORD" }, { status: 400 })),
	);
	const headers = new Headers();

	for (let attempt = 0; attempt < 10; attempt += 1) {
		await expect(twoFactorService.disable(headers, "wrong")).rejects.toMatchObject({ code: "auth.two_factor.invalid_password" });
	}
	await expect(twoFactorService.disable(headers, "wrong")).rejects.toMatchObject({
		category: "too_many_requests",
		code: "rate_limit.exceeded",
	});
});

test("a TOTP code that signed someone in is refused the second time, while a rejected code can be retried", async () => {
	let accept = false;
	stubs.push(
		stubMethod(betterAuthApi, "resolvePendingTwoFactorUserId", () => "replay-user-1"),
		stubMethod(betterAuthApi, "verifyTotp", () =>
			accept ? Response.json({ token: "t" }, { status: 200 }) : Response.json({}, { status: 401 }),
		),
	);
	const headers = new Headers({ "x-reelvault-client-ip": "203.0.113.10" });

	await expect(twoFactorService.verifyTotp(headers, "123456")).rejects.toMatchObject({
		category: "unauthorized",
		code: "auth.two_factor.invalid_code",
	});
	accept = true;
	expect((await twoFactorService.verifyTotp(headers, "123456")).status).toBe(200);
	await expect(twoFactorService.verifyTotp(headers, "123456")).rejects.toMatchObject({
		category: "unauthorized",
		code: "auth.two_factor.invalid_code",
	});
});

test("the same authenticator code signs in a second account after it signed in the first", async () => {
	let pendingUserId: string | null = "cross-user-a";
	stubs.push(
		stubMethod(betterAuthApi, "resolvePendingTwoFactorUserId", () => pendingUserId),
		stubMethod(betterAuthApi, "verifyTotp", () => Response.json({ token: "t" }, { status: 200 })),
	);
	const headers = new Headers({ "x-reelvault-client-ip": "203.0.113.20" });

	expect((await twoFactorService.verifyTotp(headers, "123456")).status).toBe(200);

	pendingUserId = "cross-user-b";
	expect((await twoFactorService.verifyTotp(headers, "123456")).status).toBe(200);
});

function errorCode(error: unknown): string | undefined {
	return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

test("a valid code is accepted at most once, and an invalid code is never burned", async () => {
	let validByCode = new Map<string, boolean>();
	let calls = 0;
	let pendingUserId = "property-user-0";
	stubs.push(
		stubMethod(betterAuthApi, "resolvePendingTwoFactorUserId", () => pendingUserId),
		stubMethod(betterAuthApi, "verifyTotp", (input: { code: string }) => {
			calls += 1;
			const accept = validByCode.get(input.code) ?? false;

			return accept ? Response.json({ token: "t" }, { status: 200 }) : Response.json({}, { status: 401 });
		}),
	);
	let runIndex = 0;

	await checkPropertyAsync(
		custom((random) => ({
			valid: Array.from({ length: 4 }, () => random() < 0.5),
			attempts: Array.from({ length: 1 + Math.floor(random() * 20) }, () => Math.floor(random() * 4)),
		})),
		async ({ valid, attempts }) => {
			runIndex += 1;
			pendingUserId = `property-user-${runIndex}`;
			const codeOf = (index: number) => `run-${runIndex}-code-${index}`;
			validByCode = new Map(valid.map((isValid, index) => [codeOf(index), isValid]));
			calls = 0;
			const accepted = new Set<number>();

			for (const [attemptIndex, codeIndex] of attempts.entries()) {
				const headers = new Headers({ "x-reelvault-client-ip": `203.0.113.${attemptIndex + 1}` });
				const code = codeOf(codeIndex);
				const callsBefore = calls;
				const alreadyAccepted = accepted.has(codeIndex);
				type Outcome = { kind: "resolved"; status: number } | { kind: "rejected"; code: string | undefined; calls: number };
				let outcome: Outcome;
				try {
					outcome = { kind: "resolved", status: (await twoFactorService.verifyTotp(headers, code)).status };
				} catch (error) {
					outcome = { kind: "rejected", code: errorCode(error), calls: calls - callsBefore };
				}

				let expected: Outcome = { kind: "rejected", code: "auth.two_factor.invalid_code", calls: 1 };
				if (alreadyAccepted) expected = { kind: "rejected", code: "auth.two_factor.invalid_code", calls: 0 };
				else if (valid[codeIndex]) expected = { kind: "resolved", status: 200 };

				expect(outcome).toEqual(expected);
				if (outcome.kind === "resolved") accepted.add(codeIndex);
			}
		},
		{ runs: 100, seed: 0x544f5450 },
	);
});

test("backup-code guesses from rotating addresses are refused once the account ceiling is spent", async () => {
	stubs.push(
		stubMethod(betterAuthApi, "resolvePendingTwoFactorUserId", () => "ceiling-user"),
		stubMethod(betterAuthApi, "verifyBackupCode", () => Response.json({}, { status: 401 })),
	);

	for (let index = 1; index <= 50; index += 1) {
		const headers = new Headers({ "x-reelvault-client-ip": `203.0.113.${index}` });
		await expect(twoFactorService.verifyBackupCode(headers, "guess")).rejects.toMatchObject({
			category: "unauthorized",
			code: "auth.two_factor.invalid_backup_code",
		});
	}

	const headers = new Headers({ "x-reelvault-client-ip": "198.51.100.99" });
	await expect(twoFactorService.verifyBackupCode(headers, "guess")).rejects.toMatchObject({
		category: "too_many_requests",
		code: "rate_limit.exceeded",
	});
});

test("records a two-factor rate-limit refusal without the submitted code", async () => {
	await insertUsers(db.client(), {
		id: "throttled-two-factor-user",
		name: "Throttled",
		email: "throttled@example.com",
		emailVerified: true,
	});
	stubs.push(
		stubMethod(betterAuthApi, "resolvePendingTwoFactorUserId", () => "throttled-two-factor-user"),
		stubMethod(betterAuthApi, "verifyBackupCode", () => Response.json({}, { status: 401 })),
	);
	const headers = new Headers({
		"x-reelvault-client-ip": "203.0.113.200",
		"x-request-id": "req-two-factor-limit",
		"user-agent": "audit-test",
	});

	for (let attempt = 0; attempt < 10; attempt += 1) {
		await expect(twoFactorService.verifyBackupCode(headers, "SUPER-SECRET-BACKUP-CODE")).rejects.toMatchObject({
			code: "auth.two_factor.invalid_backup_code",
		});
	}
	await expect(twoFactorService.verifyBackupCode(headers, "SUPER-SECRET-BACKUP-CODE")).rejects.toMatchObject({
		code: "rate_limit.exceeded",
	});
	await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 11);
	const rows = await selectAdminAuditLogs(db.client());
	const failures = rows.filter((row) => row.resourceType === "auth.two_factor");
	expect(failures).toHaveLength(10);
	expect(failures[0]).toMatchObject({
		resourceId: "throttled-two-factor-user",
		actorUserId: "throttled-two-factor-user",
		requestId: "req-two-factor-limit",
		ipAddress: "203.0.113.200",
		userAgent: "audit-test",
	});
	expect(JSON.parse(failures[0]?.afterJson ?? "{}")).toEqual({
		outcome: "failure",
		code: "auth.two_factor.invalid_backup_code",
		method: "backupCode",
	});
	const limited = rows.find((row) => row.resourceType === "auth.rate_limit");
	expect(limited).toMatchObject({
		resourceType: "auth.rate_limit",
		resourceId: "throttled-two-factor-user",
		requestId: "req-two-factor-limit",
		ipAddress: "203.0.113.200",
		userAgent: "audit-test",
	});
	expect(JSON.parse(limited?.afterJson ?? "{}")).toEqual({
		outcome: "denied",
		code: "rate_limit.exceeded",
		scope: "two_factor",
		limit: "address",
		retryAfterSeconds: 300,
	});
	expect(JSON.stringify(rows)).not.toContain("SUPER-SECRET-BACKUP-CODE");
});

test("a correct backup code signs in and clears the failures counted against its address", async () => {
	let accept = false;
	stubs.push(
		stubMethod(betterAuthApi, "resolvePendingTwoFactorUserId", () => "backup-reset-user"),
		stubMethod(betterAuthApi, "verifyBackupCode", () =>
			accept ? Response.json({ token: "t" }, { status: 200 }) : Response.json({}, { status: 401 }),
		),
	);
	const headers = new Headers({ "x-reelvault-client-ip": "203.0.113.77" });

	for (let attempt = 0; attempt < 9; attempt += 1) {
		await expect(twoFactorService.verifyBackupCode(headers, "guess")).rejects.toMatchObject({
			category: "unauthorized",
			code: "auth.two_factor.invalid_backup_code",
		});
	}

	accept = true;
	expect((await twoFactorService.verifyBackupCode(headers, "the-real-one")).status).toBe(200);

	accept = false;
	// Without the reset the address would already be at its limit here.
	for (let attempt = 0; attempt < 9; attempt += 1) {
		await expect(twoFactorService.verifyBackupCode(headers, "guess")).rejects.toMatchObject({
			category: "unauthorized",
			code: "auth.two_factor.invalid_backup_code",
		});
	}
});

test("the signed-in account sees how many backup codes it can still use", async () => {
	stubs.push(stubMethod(betterAuthApi, "getSessionUserId", () => "user-1"));
	const encrypted = await symmetricEncrypt({
		key: env.BETTER_AUTH_SECRET,
		data: JSON.stringify(["code-one", "code-two"]),
	});
	await insertUsers(db.client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertTwoFactors(db.client(), { userId: "user-1", secret: "secret-1", backupCodes: encrypted });

	expect(await twoFactorService.countRemainingBackupCodes(new Headers())).toEqual({ remaining: 2 });
});

test("an account with no session reads no backup-code count", async () => {
	stubs.push(stubMethod(betterAuthApi, "getSessionUserId", () => null));

	await expect(twoFactorService.countRemainingBackupCodes(new Headers())).rejects.toMatchObject({
		category: "unauthorized",
		code: "auth.session_invalid",
	});
});

test("enabling two-factor announces the account whose session the caller used", async () => {
	stubs.push(
		stubMethod(betterAuthApi, "enableTwoFactor", () => new Response("{}", { status: 200 })),
		stubMethod(betterAuthApi, "getSessionUserId", () => "user-1"),
	);
	const announced: Array<{ userId: string; enabled: boolean }> = [];
	const unsubscribe = pluginEventBus.on("two-factor-toggle-observer", "user.two-factor-changed", (payload) => {
		announced.push({ userId: payload.userId, enabled: payload.enabled });
	});

	try {
		const response = await twoFactorService.enable(new Headers(), "pw");
		await waitFor(() => announced.length === 1);

		expect(response.status).toBe(200);
	} finally {
		unsubscribe();
	}

	expect(announced).toEqual([{ userId: "user-1", enabled: true }]);
});

test("disabling two-factor announces the account whose session the caller used", async () => {
	stubs.push(
		stubMethod(betterAuthApi, "disableTwoFactor", () => new Response("{}", { status: 200 })),
		stubMethod(betterAuthApi, "getSessionUserId", () => "user-1"),
	);
	const announced: Array<{ userId: string; enabled: boolean }> = [];
	const unsubscribe = pluginEventBus.on("two-factor-toggle-observer", "user.two-factor-changed", (payload) => {
		announced.push({ userId: payload.userId, enabled: payload.enabled });
	});

	try {
		const response = await twoFactorService.disable(new Headers(), "pw");
		await waitFor(() => announced.length === 1);

		expect(response.status).toBe(200);
	} finally {
		unsubscribe();
	}

	expect(announced).toEqual([{ userId: "user-1", enabled: false }]);
});

test("refuses disabling two-factor while the enforcement policy covers the account", async () => {
	systemSettingsStore.setRuntimeValue("auth.twoFactorMode", "all");
	await insertUsers(db.client(), {
		id: "user-1",
		name: "Ann",
		email: "ann@example.com",
		emailVerified: true,
		twoFactorEnabled: true,
	});
	const disable = stubMethod(betterAuthApi, "disableTwoFactor", () => new Response("{}", { status: 200 }));
	stubs.push(
		disable,
		stubMethod(betterAuthApi, "getSessionUserId", () => "user-1"),
	);

	await expect(twoFactorService.disable(new Headers(), "pw")).rejects.toMatchObject({
		category: "forbidden",
		code: "auth.two_factor_required",
	});
	expect(disable.calls).toEqual([]);
});

test("a two-factor change made with no session announces no account", async () => {
	stubs.push(
		stubMethod(betterAuthApi, "enableTwoFactor", () => new Response("{}", { status: 200 })),
		stubMethod(betterAuthApi, "getSessionUserId", () => null),
	);
	const announced: Array<{ userId: string; enabled: boolean }> = [];
	const unsubscribe = pluginEventBus.on("two-factor-toggle-observer", "user.two-factor-changed", (payload) => {
		announced.push({ userId: payload.userId, enabled: payload.enabled });
	});

	try {
		const response = await twoFactorService.enable(new Headers(), "pw");

		expect(response.status).toBe(200);
		await sleep(30);
	} finally {
		unsubscribe();
	}

	expect(announced).toEqual([]);
});
