import { afterEach, describe, expect, test } from "bun:test";
import { sleep } from "bun";
import { serverConfig } from "@/config/server/server.config";
import { DAY } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { registerTypeboxFormats } from "@/config/typebox-formats.config";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { firstRunSetupService } from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";
import { clearPasswordConfirmations } from "@/services/auth/password/password-confirm.limiter";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { verifyAccountPassword } from "@/utils/crypto/password-hash.utils";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { pushDeviceSeedForSession } from "../../../tests/helpers/push-devices.fixture";
import { connectSocketDouble, unregisterSocketDoubles } from "../../../tests/helpers/realtime-socket.helper";
import {
	insertAccounts,
	insertPushDevices,
	insertSessions,
	insertUsers,
	selectAccounts,
	selectAdminAuditLogs,
	selectPushDevices,
	selectSessions,
} from "../../../tests/helpers/rows.fixture";
import { createMockPlaybackDecision } from "../../../tests/helpers/streaming.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { authService } from "./auth.service";

registerTypeboxFormats();

const db = useTestDatabase();

const originalEnforceDescriptor = Object.getOwnPropertyDescriptor(serverConfig.auth, "enforceTwoFactor");

function setEnforceTwoFactor(value: boolean): void {
	Object.defineProperty(serverConfig.auth, "enforceTwoFactor", { value, configurable: true });
}

const stubs: Array<{ restore(): void }> = [];
afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	unregisterSocketDoubles();
	// The throttle test writes a runtime login limit; a failing assertion must not leave it behind for other files.
	systemSettingsStore.clearRuntimeValues();
	clearPasswordConfirmations();

	if (originalEnforceDescriptor) Object.defineProperty(serverConfig.auth, "enforceTwoFactor", originalEnforceDescriptor);
});

function loginRequest(): Request {
	return new Request("http://localhost:3030/v1/auth/login", { method: "POST" });
}

describe("authService.login two-factor policy", () => {
	const OLD_ACCOUNT = new Date("2020-01-01T00:00:00.000Z");
	const NEW_ACCOUNT = new Date(Date.now() - DAY);

	let currentUser: { role: string; createdAt: Date; twoFactorEnabled?: boolean | undefined };

	function setupLogin(user: { role: string; createdAt: Date; twoFactorEnabled?: boolean | undefined }): void {
		currentUser = user;
		stubs.push(
			stubMethod(usersRepository, "findByEmail", () => ({ id: "u1", ...currentUser })),
			stubMethod(betterAuthApi, "signInEmail", () => new Response("{}", { status: 200 })),
		);
	}

	async function loginAs(email: string): Promise<string | number> {
		try {
			return (await authService.login({ email, password: "pw" }, loginRequest())).status;
		} catch (error) {
			return (error as { code?: string }).code ?? "unexpected";
		}
	}

	test("legacy enforcement rejects an account without configured TOTP", async () => {
		setEnforceTwoFactor(true);
		setupLogin({ role: "user", createdAt: OLD_ACCOUNT });

		expect(await loginAs("legacy@example.com")).toBe("auth.two_factor_required");
	});

	test("mode off allows a sign-in without a second factor", async () => {
		setEnforceTwoFactor(false);
		systemSettingsStore.setRuntimeValue("auth.twoFactorMode", "off");
		setupLogin({ role: "user", createdAt: OLD_ACCOUNT });

		expect(await loginAs("mode-off@example.com")).toBe(200);
	});

	test("mode admins requires TOTP only from administrators", async () => {
		setEnforceTwoFactor(false);
		systemSettingsStore.setRuntimeValue("auth.twoFactorMode", "admins");
		setupLogin({ role: "user", createdAt: OLD_ACCOUNT });
		expect(await loginAs("plain-user@example.com")).toBe(200);

		currentUser = { role: "admin", createdAt: OLD_ACCOUNT };
		expect(await loginAs("admin-user@example.com")).toBe("auth.two_factor_required");
	});

	test("mode all requires TOTP from every account unless it is enrolled", async () => {
		setEnforceTwoFactor(false);
		systemSettingsStore.setRuntimeValue("auth.twoFactorMode", "all");
		setupLogin({ role: "user", createdAt: OLD_ACCOUNT });
		expect(await loginAs("all-user@example.com")).toBe("auth.two_factor_required");

		currentUser = { role: "user", createdAt: OLD_ACCOUNT, twoFactorEnabled: true };
		expect(await loginAs("all-enrolled@example.com")).toBe(200);
	});

	test("an administrator without TOTP is still refused when the sign-in form capitalizes the e-mail", async () => {
		setEnforceTwoFactor(false);
		systemSettingsStore.setRuntimeValue("auth.twoFactorMode", "admins");
		await insertUsers(db.client(), {
			id: "admin-1",
			name: "Admin",
			email: "admin@example.com",
			emailVerified: true,
			role: "admin",
			createdAt: OLD_ACCOUNT,
		});
		stubs.push(stubMethod(betterAuthApi, "signInEmail", () => new Response("{}", { status: 200 })));

		expect(await loginAs("Admin@Example.com")).toBe("auth.two_factor_required");
	});

	test("new accounts sign in during the enrollment grace but not after it", async () => {
		setEnforceTwoFactor(false);
		systemSettingsStore.setRuntimeValue("auth.twoFactorMode", "all");
		systemSettingsStore.setRuntimeValue("auth.twoFactorEnrollmentGraceDays", 2);
		setupLogin({ role: "user", createdAt: NEW_ACCOUNT });
		expect(await loginAs("grace-new@example.com")).toBe(200);

		currentUser = { role: "user", createdAt: OLD_ACCOUNT };
		expect(await loginAs("grace-old@example.com")).toBe("auth.two_factor_required");
	});
});

describe("authService.register", () => {
	test("forwards the invite header as registration proof", async () => {
		let deliveredToken: string | undefined;
		stubs.push(
			stubMethod(firstRunSetupService, "registerUser", (input: { inviteToken?: string | undefined }) => {
				deliveredToken = input.inviteToken;

				return Promise.resolve(new Response("{}", { status: 200 }));
			}),
		);
		const request = new Request("http://localhost:3030/v1/auth/register", {
			method: "POST",
			headers: { "x-registration-invite": "invite-token-123" },
		});

		const response = await authService.register({ email: "new@example.com", password: "password-1", username: "new-user" }, request);

		expect(response.status).toBe(200);
		expect(deliveredToken).toBe("invite-token-123");
	});
});

describe("authService.changePassword", () => {
	const body = { currentPassword: "old-password", newPassword: "new-password-1" };
	const request = new Request("http://localhost:3030/v1/me/password", { method: "POST" });

	async function failureCode(response: Response): Promise<string | undefined> {
		stubs.push(
			stubMethod(betterAuthApi, "verifyCurrentPassword", () => Promise.resolve(true)),
			stubMethod(betterAuthApi, "changePassword", () => response),
		);
		try {
			await authService.changePassword(body, request, "user-1", "session-1");
		} catch (error) {
			return (error as { code?: string }).code;
		}

		return undefined;
	}

	test("maps a wrong current password to a 400-class code, never a 401", async () => {
		const code = await failureCode(Response.json({ code: "INVALID_PASSWORD" }, { status: 400 }));

		expect(code).toBe("auth.invalid_current_password");
	});

	test("refuses a wrong current password before hashing or changing the password", async () => {
		let changes = 0;
		stubs.push(
			stubMethod(betterAuthApi, "verifyCurrentPassword", () => Promise.resolve(false)),
			stubMethod(betterAuthApi, "changePassword", () => {
				changes += 1;

				return Promise.resolve(Response.json({}, { status: 200 }));
			}),
		);

		await expect(authService.changePassword(body, request, "user-1", "session-1")).rejects.toMatchObject({
			category: "validation",
			code: "auth.invalid_current_password",
		});
		expect(changes).toBe(0);
	});

	test("refuses a common new password before verifying or changing it", async () => {
		let verifications = 0;
		stubs.push(
			stubMethod(betterAuthApi, "verifyCurrentPassword", () => {
				verifications += 1;

				return Promise.resolve(true);
			}),
			stubMethod(betterAuthApi, "changePassword", () => Promise.resolve(Response.json({}, { status: 200 }))),
		);

		await expect(
			authService.changePassword({ currentPassword: "old-password", newPassword: "password123" }, request, "user-1", "session-1"),
		).rejects.toMatchObject({
			category: "validation",
			code: "auth.weak_password",
		});
		expect(verifications).toBe(0);
	});

	test("shares one password-confirmation budget with the other sensitive routes", async () => {
		stubs.push(stubMethod(betterAuthApi, "verifyCurrentPassword", () => Promise.resolve(false)));
		const attempt = async (): Promise<string | undefined> => {
			try {
				await authService.changePassword(body, request, "user-budget", "session-1");
			} catch (error) {
				return (error as { code?: string }).code;
			}

			return undefined;
		};

		for (let index = 0; index < 10; index += 1) expect(await attempt()).toBe("auth.invalid_current_password");
		expect(await attempt()).toBe("rate_limit.exceeded");
	});
});

/** Ann (user-1) has two sessions and two phones; Ben (user-2) has one session and one phone. */
async function seedAccountsWithSessionsAndDevices(): Promise<void> {
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true },
		{ id: "user-2", name: "Ben", email: "ben@example.com", emailVerified: true },
	]);
	const expiresAt = new Date(Date.now() + DAY);
	await insertSessions(db.client(), [
		{ id: "session-1", userId: "user-1", token: "token-1", expiresAt },
		{ id: "session-2", userId: "user-1", token: "token-2", expiresAt },
		{ id: "session-x", userId: "user-2", token: "token-x", expiresAt },
	]);
	await insertPushDevices(db.client(), [
		pushDeviceSeedForSession("device-1a", "user-1", "ExponentPushToken[device-1a]", "session-1"),
		pushDeviceSeedForSession("device-1b", "user-1", "ExponentPushToken[device-1b]", "session-2"),
		pushDeviceSeedForSession("device-2a", "user-2", "ExponentPushToken[device-2a]", "session-x"),
	]);
}

function sessionLogoutRequest(): Request {
	return new Request("http://localhost:3030/v1/auth/logout", {
		method: "POST",
		headers: { cookie: "better-auth.session_token=token-1" },
	});
}

function stubLogout(sessionId = "session-1"): void {
	stubs.push(
		stubMethod(betterAuthApi, "getSessionIdentity", () => ({ userId: "user-1", sessionId })),
		stubMethod(betterAuthApi, "signOut", () => Response.json({ success: true }, { status: 200 })),
	);
}

describe("authService sessions and push devices", () => {
	const body = { currentPassword: "old-password", newPassword: "new-password-1" };
	const request = new Request("http://localhost:3030/v1/me/password", { method: "POST" });

	test("a password change keeps the caller's new session, ends the others and removes the account's push devices", async () => {
		await seedAccountsWithSessionsAndDevices();
		const caller = connectSocketDouble("conn-caller", "user-1", "session-1");
		const otherPhone = connectSocketDouble("conn-phone", "user-1", "session-2");
		stubs.push(
			stubMethod(betterAuthApi, "verifyCurrentPassword", () => Promise.resolve(true)),
			stubMethod(betterAuthApi, "changePassword", async () => {
				// Better Auth deletes every session of the account and opens one for the caller (its revokeOtherSessions flag is forced on).
				await sessionsRepository.deleteForUsers(["user-1"]);
				const expiresAt = new Date(Date.now() + DAY);
				await insertSessions(db.client(), { id: "session-new", userId: "user-1", token: "token-new", expiresAt });

				return Response.json({ token: "token-new" }, { status: 200 });
			}),
		);

		await authService.changePassword(body, request, "user-1", "session-1");

		expect((await selectSessions(db.client())).map((row) => row.id).toSorted()).toEqual(["session-new", "session-x"]);
		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-2a"]);
		expect(otherPhone.eventTypes).toEqual(["auth:session:revoked"]);
		expect(otherPhone.closed).toBe(true);
		expect(caller.eventTypes).toEqual([]);
		expect(caller.closed).toBe(false);
	});

	test("a refused password change keeps every session and push device", async () => {
		await seedAccountsWithSessionsAndDevices();
		stubs.push(
			stubMethod(betterAuthApi, "verifyCurrentPassword", () => Promise.resolve(false)),
			stubMethod(betterAuthApi, "changePassword", () => Response.json({ code: "INVALID_PASSWORD" }, { status: 400 })),
		);

		await expect(authService.changePassword(body, request, "user-1", "session-1")).rejects.toMatchObject({
			code: "auth.invalid_current_password",
		});

		expect((await selectSessions(db.client())).map((row) => row.id).toSorted()).toEqual(["session-1", "session-2", "session-x"]);
		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-1a", "device-1b", "device-2a"]);
	});

	test("signing out of one session removes only that session's push device and keeps the other sessions' devices", async () => {
		await seedAccountsWithSessionsAndDevices();
		stubLogout();

		await authService.logout(sessionLogoutRequest());

		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-1b", "device-2a"]);
	});

	test("signing out ends the streams and socket of the signed-out session and leaves the account's other session playing", async () => {
		await seedAccountsWithSessionsAndDevices();
		const decision = createMockPlaybackDecision({ mode: "direct-stream", videoTranscode: false, audioTranscode: false, reason: "test" });
		for (const [playbackId, authSessionId] of [
			["logout-playback-own", "session-1"],
			["logout-playback-other", "session-2"],
		] as const) {
			streamingManager.registerSession(playbackId, {
				mediaFileId: "media-1",
				profileId: "profile-user-1",
				decision,
				inputPath: "/media/a.mkv",
			});
			streamingManager.setSessionContext(playbackId, {
				userId: "user-1",
				authSessionId,
				input: {},
				signature: "sig",
				subtitleLanguage: null,
				subtitlesEnabled: false,
				forcedSubtitlesOnly: false,
				subtitleId: null,
				subtitleStreamIndex: null,
				subtitleType: null,
			});
		}
		const ownSocket = connectSocketDouble("conn-logout-own", "user-1", "session-1");
		const otherSocket = connectSocketDouble("conn-logout-other", "user-1", "session-2");
		stubLogout();

		try {
			await authService.logout(sessionLogoutRequest());

			expect(streamingManager.getSessionAccess("logout-playback-own")).toBeUndefined();
			expect(streamingManager.getSessionAccess("logout-playback-other")).toEqual({ mediaFileId: "media-1", profileId: "profile-user-1" });
			expect(ownSocket.eventTypes).toEqual(["auth:session:revoked"]);
			expect(ownSocket.closed).toBe(true);
			expect(otherSocket.eventTypes).toEqual([]);
			expect(otherSocket.closed).toBe(false);
		} finally {
			await streamingManager.discardSession("logout-playback-other");
		}
	});
});

describe("authService password change API keys", () => {
	const body = { currentPassword: "old-password", newPassword: "new-password-1" };
	const request = new Request("http://localhost:3030/v1/me/password", { method: "POST" });

	test("a password change revokes the account's API keys and keeps other accounts' keys", async () => {
		await seedAccountsWithSessionsAndDevices();
		const ownKey = await apiKeysService.create({ name: "own", scope: "full", creatorUserId: "user-1" });
		const otherKey = await apiKeysService.create({ name: "other", scope: "read_only", creatorUserId: "user-2" });
		stubs.push(
			stubMethod(betterAuthApi, "verifyCurrentPassword", () => Promise.resolve(true)),
			stubMethod(betterAuthApi, "changePassword", async () => {
				await sessionsRepository.deleteForUsers(["user-1"]);
				await insertSessions(db.client(), {
					id: "session-new",
					userId: "user-1",
					token: "token-new",
					expiresAt: new Date(Date.now() + DAY),
				});

				return Response.json({ token: "token-new" }, { status: 200 });
			}),
		);

		await authService.changePassword(body, request, "user-1", "session-1");

		expect(await apiKeysService.authenticate(ownKey.key)).toBeUndefined();
		expect((await apiKeysService.authenticate(otherKey.key))?.id).toBe(otherKey.id);
	});
});

describe("authService.logout announcements", () => {
	function logoutRequest(): Request {
		return new Request("http://localhost:3030/v1/auth/logout", {
			method: "POST",
			headers: { cookie: "better-auth.session_token=token-1" },
		});
	}

	function observeLogouts(): { announced: Array<{ userId: string }>; unsubscribe: () => void } {
		const announced: Array<{ userId: string }> = [];
		const unsubscribe = pluginEventBus.on("logout-observer", "user.logged-out", (payload) => {
			announced.push({ userId: payload.userId });
		});

		return { announced, unsubscribe };
	}

	test("signing out announces the account whose session the caller used", async () => {
		stubs.push(
			stubMethod(betterAuthApi, "getSessionIdentity", () => ({ userId: "user-1", sessionId: "session-1" })),
			stubMethod(betterAuthApi, "signOut", () => Response.json({ success: true }, { status: 200 })),
		);
		const { announced, unsubscribe } = observeLogouts();

		try {
			const response = await authService.logout(logoutRequest());
			await waitFor(() => announced.length === 1);

			expect(response.status).toBe(200);
		} finally {
			unsubscribe();
		}

		expect(announced).toEqual([{ userId: "user-1" }]);
	});

	test("signing out with no session announces no account", async () => {
		stubs.push(
			stubMethod(betterAuthApi, "getSessionIdentity", () => null),
			stubMethod(betterAuthApi, "signOut", () => Response.json({ success: true }, { status: 200 })),
		);
		const { announced, unsubscribe } = observeLogouts();

		try {
			const response = await authService.logout(logoutRequest());

			expect(response.status).toBe(200);
			await sleep(30);
		} finally {
			unsubscribe();
		}

		expect(announced).toEqual([]);
	});

	test("a refused sign-out announces no account", async () => {
		stubs.push(
			stubMethod(betterAuthApi, "getSessionIdentity", () => ({ userId: "user-1", sessionId: "session-1" })),
			stubMethod(betterAuthApi, "signOut", () => Response.json({}, { status: 401 })),
		);
		const { announced, unsubscribe } = observeLogouts();

		try {
			const response = await authService.logout(logoutRequest());

			expect(response.status).toBe(401);
			await sleep(30);
		} finally {
			unsubscribe();
		}

		expect(announced).toEqual([]);
	});
});

describe("authService.login password hash upgrade", () => {
	const LEGACY_HASH =
		"00112233445566778899aabbccddeeff:c3b39f3eda79a45635ff935ee89c8c242531c4d6c6b5fe6bc27a369e3e1e16527bc69395cf710c41dcab0029263692fd327e358e9dc6bcdc7367f97f93ca44a0";

	test("rehashes a legacy password hash after a successful sign-in", async () => {
		setEnforceTwoFactor(false);
		await insertUsers(db.client(), { id: "legacy-user", name: "Legacy", email: "legacy-hash@example.com", emailVerified: true });
		await insertAccounts(db.client(), {
			id: "legacy-account",
			accountId: "legacy-user",
			providerId: "credential",
			userId: "legacy-user",
			password: LEGACY_HASH,
		});
		stubs.push(stubMethod(betterAuthApi, "signInEmail", () => new Response("{}", { status: 200 })));

		const response = await authService.login({ email: "legacy-hash@example.com", password: "legacy-password" }, loginRequest());
		const [account] = await selectAccounts(db.client());

		expect(response.status).toBe(200);
		expect(account?.password?.startsWith("$scrypt$v=1$N=131072,r=8,p=1,dkLen=64$")).toBe(true);
		expect(await verifyAccountPassword({ hash: account?.password ?? "", password: "legacy-password" })).toBe(true);
	});

	test("leaves the stored hash unchanged when sign-in fails", async () => {
		setEnforceTwoFactor(false);
		await insertUsers(db.client(), { id: "legacy-fail", name: "Legacy", email: "legacy-fail@example.com", emailVerified: true });
		await insertAccounts(db.client(), {
			id: "legacy-fail-account",
			accountId: "legacy-fail",
			providerId: "credential",
			userId: "legacy-fail",
			password: LEGACY_HASH,
		});
		stubs.push(stubMethod(betterAuthApi, "signInEmail", () => Response.json({ code: "INVALID_EMAIL_OR_PASSWORD" }, { status: 401 })));

		await expect(authService.login({ email: "legacy-fail@example.com", password: "wrong-password" }, loginRequest())).rejects.toMatchObject(
			{
				code: "auth.invalid_credentials",
			},
		);
		const [account] = await selectAccounts(db.client());

		expect(account?.password).toBe(LEGACY_HASH);
	});
});

describe("authService.login attempt throttle", () => {
	test("a successful sign-in clears the failed attempts counted against the account", async () => {
		const limit = serverConfig.auth.loginAccountMaxAttempts;
		systemSettingsStore.setRuntimeValue("auth.rateLimit.loginAccountMaxAttempts", 3);
		setEnforceTwoFactor(false);
		let outcome: "wrong" | "right" = "wrong";
		stubs.push(
			stubMethod(betterAuthApi, "signInEmail", () =>
				outcome === "wrong" ? Response.json({ code: "INVALID_EMAIL_OR_PASSWORD" }, { status: 401 }) : new Response("{}", { status: 200 }),
			),
		);
		const attempt = async () => {
			try {
				return (await authService.login({ email: "typos@example.com", password: "pw" }, loginRequest())).status;
			} catch (error) {
				return (error as { code?: string }).code;
			}
		};

		expect(await attempt()).toBe("auth.invalid_credentials");
		expect(await attempt()).toBe("auth.invalid_credentials");
		outcome = "right";
		expect(await attempt()).toBe(200);
		outcome = "wrong";
		// Without the reset the account would already be at its 3-attempt ceiling here.
		expect(await attempt()).toBe("auth.invalid_credentials");
		expect(await attempt()).toBe("auth.invalid_credentials");

		systemSettingsStore.clearRuntimeValues();
		expect(serverConfig.auth.loginAccountMaxAttempts).toBe(limit);
	});
});

describe("authService.login security audit", () => {
	test("records a failed password login with client metadata and without the password", async () => {
		setEnforceTwoFactor(false);
		stubs.push(stubMethod(betterAuthApi, "signInEmail", () => Response.json({ code: "INVALID_EMAIL_OR_PASSWORD" }, { status: 401 })));
		const request = new Request("http://localhost:3030/v1/auth/login", {
			method: "POST",
			headers: {
				"x-reelvault-client-ip": "203.0.113.9",
				"x-request-id": "req-login-fail",
				"user-agent": "audit-test",
			},
		});

		await expect(authService.login({ email: "Victim@Example.com", password: "TOP-SECRET-PASSWORD" }, request)).rejects.toMatchObject({
			category: "unauthorized",
			code: "auth.invalid_credentials",
		});
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 1);

		const rows = await selectAdminAuditLogs(db.client());
		expect(rows).toMatchObject([
			{
				resourceType: "auth.login",
				resourceId: "victim@example.com",
				requestId: "req-login-fail",
				ipAddress: "203.0.113.9",
				userAgent: "audit-test",
			},
		]);
		expect(JSON.parse(rows[0]?.afterJson ?? "{}")).toEqual({ outcome: "failure", code: "auth.invalid_credentials" });
		expect(JSON.stringify(rows)).not.toContain("TOP-SECRET-PASSWORD");
	});

	test("records a login lockout as a security event without the password", async () => {
		setEnforceTwoFactor(false);
		systemSettingsStore.setRuntimeValue("auth.rateLimit.loginAccountMaxAttempts", 3);
		stubs.push(stubMethod(betterAuthApi, "signInEmail", () => Response.json({ code: "INVALID_EMAIL_OR_PASSWORD" }, { status: 401 })));
		const request = new Request("http://localhost:3030/v1/auth/login", {
			method: "POST",
			headers: {
				"x-reelvault-client-ip": "203.0.113.10",
				"x-request-id": "req-login-lockout",
				"user-agent": "audit-test",
			},
		});

		for (let attempt = 0; attempt < 3; attempt += 1) {
			await expect(authService.login({ email: "Locked@Example.com", password: "TOP-SECRET-PASSWORD" }, request)).rejects.toMatchObject({
				code: "auth.invalid_credentials",
			});
		}
		await expect(authService.login({ email: "Locked@Example.com", password: "TOP-SECRET-PASSWORD" }, request)).rejects.toMatchObject({
			code: "rate_limit.exceeded",
		});
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 4);

		const rows = await selectAdminAuditLogs(db.client());
		const lockout = rows.find((row) => row.resourceType === "auth.login_lockout");
		expect(lockout).toMatchObject({
			resourceType: "auth.login_lockout",
			resourceId: "locked@example.com",
			requestId: "req-login-lockout",
			ipAddress: "203.0.113.10",
			userAgent: "audit-test",
		});
		expect(JSON.parse(lockout?.afterJson ?? "{}")).toMatchObject({
			outcome: "locked",
			code: "rate_limit.exceeded",
			retryAfterSeconds: expect.any(Number),
		});
		expect(JSON.stringify(rows)).not.toContain("TOP-SECRET-PASSWORD");
	});
});

describe("authService.login lockout by client address", () => {
	/** A distinct, valid IPv4 address per index, so one attempt never shares another's address bucket. */
	function uniqueAddress(index: number): string {
		return `10.${(index >> 16) & 255}.${(index >> 8) & 255}.${index & 255}`;
	}

	async function loginFrom(email: string, clientAddress: string): Promise<number | string | undefined> {
		const request = new Request("http://localhost:3030/v1/auth/login", {
			method: "POST",
			headers: { "x-reelvault-client-ip": clientAddress },
		});

		try {
			return (await authService.login({ email, password: "pw" }, request)).status;
		} catch (error) {
			return (error as { code?: string }).code;
		}
	}

	test("failures from one address do not lock the owner out from another address", async () => {
		systemSettingsStore.setRuntimeValue("auth.rateLimit.loginAccountMaxAttempts", 3);
		setEnforceTwoFactor(false);
		let correctPassword = false;
		stubs.push(
			stubMethod(betterAuthApi, "signInEmail", () =>
				correctPassword ? new Response("{}", { status: 200 }) : Response.json({ code: "INVALID_EMAIL_OR_PASSWORD" }, { status: 401 }),
			),
		);
		const email = "owner-lockout@example.com";

		for (let attempt = 0; attempt < 3; attempt += 1) {
			expect(await loginFrom(email, "203.0.113.7")).toBe("auth.invalid_credentials");
		}
		expect(await loginFrom(email, "203.0.113.7")).toBe("rate_limit.exceeded");

		correctPassword = true;
		expect(await loginFrom(email, "198.51.100.20")).toBe(200);
	});

	test("successful sign-ins neither spend nor leave failures on the account ceiling", async () => {
		setEnforceTwoFactor(false);
		stubs.push(stubMethod(betterAuthApi, "signInEmail", () => new Response("{}", { status: 200 })));
		const email = "ceiling-success@example.com";
		const results: Array<number | string | undefined> = [];

		for (let index = 0; index < 51; index += 1) {
			const request = new Request("http://localhost:3030/v1/auth/login", {
				method: "POST",
				headers: { "x-reelvault-client-ip": `203.0.114.${index}` },
			});
			results.push((await authService.login({ email, password: "pw" }, request)).status);
		}

		expect(new Set(results)).toEqual(new Set([200]));
	});

	test("attempts refused by a spent address bucket do not fill the account ceiling", async () => {
		systemSettingsStore.setRuntimeValue("auth.rateLimit.loginAccountMaxAttempts", 3);
		setEnforceTwoFactor(false);
		stubs.push(stubMethod(betterAuthApi, "signInEmail", () => Response.json({ code: "INVALID_EMAIL_OR_PASSWORD" }, { status: 401 })));
		const email = "ceiling-blocked-address@example.com";

		for (let index = 0; index < 3; index += 1) {
			expect(await loginFrom(email, "203.0.113.5")).toBe("auth.invalid_credentials");
		}
		for (let index = 0; index < 50; index += 1) {
			expect(await loginFrom(email, "203.0.113.5")).toBe("rate_limit.exceeded");
		}

		expect(await loginFrom(email, "198.51.100.77")).toBe("auth.invalid_credentials");
	});

	test("a correct password signs in after the account ceiling, waiting a capped delay instead of being refused", async () => {
		systemSettingsStore.setRuntimeValue("auth.rateLimit.loginAccountMaxAttempts", 3);
		setEnforceTwoFactor(false);
		let correctPassword = false;
		const sleepStub = stubMethod(Bun, "sleep", () => Promise.resolve());
		stubs.push(
			stubMethod(betterAuthApi, "signInEmail", () =>
				correctPassword ? new Response("{}", { status: 200 }) : Response.json({ code: "INVALID_EMAIL_OR_PASSWORD" }, { status: 401 }),
			),
			sleepStub,
		);
		const email = "ceiling-delay@example.com";

		for (let index = 0; index < 52; index += 1) {
			expect(await loginFrom(email, uniqueAddress(index))).toBe("auth.invalid_credentials");
		}
		correctPassword = true;
		expect(await loginFrom(email, uniqueAddress(52))).toBe(200);
		// Two seconds per attempt past the ceiling, capped at five.
		expect(sleepStub.calls).toEqual([[2000], [4000], [5000]]);
	});

	test("refuses every address once the account reaches its hard attempt limit", async () => {
		systemSettingsStore.setRuntimeValue("auth.rateLimit.loginAccountMaxAttempts", 3);
		setEnforceTwoFactor(false);
		stubs.push(
			stubMethod(betterAuthApi, "signInEmail", () => Response.json({ code: "INVALID_EMAIL_OR_PASSWORD" }, { status: 401 })),
			stubMethod(Bun, "sleep", () => Promise.resolve()),
		);
		const email = "ceiling-hard-limit@example.com";

		for (let index = 0; index < 300; index += 1) {
			expect(await loginFrom(email, uniqueAddress(index))).toBe("auth.invalid_credentials");
		}

		expect(await loginFrom(email, uniqueAddress(300))).toBe("rate_limit.exceeded");
	});
});
