import { afterEach, describe, expect, test } from "bun:test";
import { serverConfig } from "@/config/server/server.config";
import { DAY } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import type { ProfileRow } from "@/repositories/profiles.repository";
import { usersRepository } from "@/repositories/users.repository";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { authService, toPublicProfile } from "./auth.service";
import { firstRunSetupService } from "./setup/first-run-setup.service";

const originalEnforceDescriptor = Object.getOwnPropertyDescriptor(serverConfig.auth, "enforceTwoFactor");

function setEnforceTwoFactor(value: boolean): void {
	Object.defineProperty(serverConfig.auth, "enforceTwoFactor", { value, configurable: true });
}

const stubs: Array<{ restore(): void }> = [];
afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	// The throttle test writes a runtime login limit; a failing assertion must not leave it behind for other files.
	systemSettingsStore.clearRuntimeValues();

	if (originalEnforceDescriptor) Object.defineProperty(serverConfig.auth, "enforceTwoFactor", originalEnforceDescriptor);
});

function loginRequest(): Request {
	return new Request("http://localhost:3030/v1/auth/login", { method: "POST" });
}

describe("toPublicProfile", () => {
	test("publishes the kids flag on the signed-in profile", () => {
		const row: ProfileRow = {
			id: "profile-1",
			userId: "user-1",
			name: "Kids",
			avatarUrl: null,
			pin: "hashed-pin",
			kids: true,
			ratingCeiling: null,
			blockPlayback: false,
			blockProfileCreation: false,
			createdAt: new Date("2026-01-01T00:00:00.000Z"),
			updatedAt: new Date("2026-01-02T00:00:00.000Z"),
		};

		expect(toPublicProfile(row).kids).toBe(true);
	});
});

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
	const request = new Request("http://localhost:3030/v1/auth/change-password", { method: "POST" });

	async function failureCode(response: Response): Promise<string | undefined> {
		stubs.push(stubMethod(betterAuthApi, "changePassword", () => response));
		try {
			await authService.changePassword(body, request);
		} catch (error) {
			return (error as { code?: string }).code;
		}

		return undefined;
	}

	test("maps a wrong current password to a 400-class code, never a 401", async () => {
		const code = await failureCode(Response.json({ code: "INVALID_PASSWORD" }, { status: 400 }));

		expect(code).toBe("auth.invalid_current_password");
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
