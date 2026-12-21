import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { env } from "@/config/env.config";
import { HOUR } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { createRegistrationInvitesRepository } from "@/repositories/auth/registration-invites.repository";
import { usersRepository } from "@/repositories/users/users.repository";

import { stubMethod } from "../../../../../../tests/helpers/method-stub.helper";
import { insertUsers, selectRegistrationInvites, selectUsers } from "../../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../../tests/helpers/test-database.helper";
import { firstRunSetupService, issueRegistrationInvite } from "./first-run-setup.service";

const db = useTestDatabase();

const TEST_TOKEN = "test-setup-token-0123456789abcdef";
const MAX_ACTIVE_INVITES = 256;

const ADMIN_INPUT = {
	name: "Setup Admin",
	email: "admin@example.com",
	password: "correct-horse-battery",
	clientAddress: "127.0.0.1",
	peerAddress: "127.0.0.1",
};
const NEW_USER = { name: "New User", email: "new@example.com", password: "correct-horse-battery" };

let signedUpEmails: string[] = [];

function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

function setMode(mode: "off" | "open" | "invite" | "domain_allowlist"): void {
	systemSettingsStore.setRuntimeValue("auth.registrationMode", mode);
	systemSettingsStore.setRuntimeValue("auth.allowRegistration", false);
}

// Better Auth owns the sign-up write. The stub stands in for that one call by writing the user row
// through the real table, so setup status and the administrator role are read back from the database.
const originalSignUp = betterAuthApi.signUpEmail;

beforeEach(() => {
	signedUpEmails = [];
	betterAuthApi.signUpEmail = (input) => {
		signedUpEmails.push(input.email);

		return Promise.resolve(new Response(JSON.stringify({ token: null }), { status: 200 }));
	};
});

afterEach(() => {
	betterAuthApi.signUpEmail = originalSignUp;
	systemSettingsStore.clearRuntimeValues();
});

function stubSignUp(): void {
	betterAuthApi.signUpEmail = async (input) => {
		await insertUsers(db.client(), { id: "setup-user", name: input.name, email: input.email, emailVerified: true });

		return new Response(JSON.stringify({ token: null }), { status: 200 });
	};
}

async function withFlag(flag: "true" | "false", run: () => Promise<void>): Promise<void> {
	const previous = env.SETUP_TOKEN_ENABLED;
	env.SETUP_TOKEN_ENABLED = flag;

	try {
		await run();
	} finally {
		env.SETUP_TOKEN_ENABLED = previous;
	}
}

async function withToken(token: string, run: () => Promise<void>): Promise<void> {
	const previous = env.SETUP_TOKEN;
	env.SETUP_TOKEN = token;

	try {
		await run();
	} finally {
		env.SETUP_TOKEN = previous;
	}
}

describe("firstRunSetupService", () => {
	test("getStatus reports no token required by default (SETUP_TOKEN_ENABLED=false)", async () => {
		await withFlag("false", async () => {
			const status = await firstRunSetupService.getStatus();

			expect(status).toMatchObject({ required: true, tokenRequired: false });
		});
	});

	test("getStatus reports token required when SETUP_TOKEN_ENABLED=true", async () => {
		await withFlag("true", async () => {
			const status = await firstRunSetupService.getStatus();

			expect(status).toMatchObject({ required: true, tokenRequired: true });
		});
	});

	test("createAdmin completes setup without a token when disabled and makes the user an administrator", async () => {
		await withFlag("false", async () => {
			stubSignUp();

			await firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: null });

			expect(await firstRunSetupService.getStatus()).toEqual({ required: false, tokenRequired: false });
			expect((await usersRepository.findByEmail(ADMIN_INPUT.email))?.role).toBe("admin");
		});
	});

	test("createAdmin makes the administrator of an account whose e-mail was typed with capitals", async () => {
		await withFlag("false", async () => {
			// Better Auth stores the address lowercased, whatever the form sent.
			betterAuthApi.signUpEmail = async (input) => {
				await insertUsers(db.client(), { id: "setup-user", name: input.name, email: input.email.toLowerCase(), emailVerified: true });

				return new Response(JSON.stringify({ token: null }), { status: 200 });
			};

			await firstRunSetupService.createAdmin({ ...ADMIN_INPUT, email: "Admin@Example.com", token: null });

			expect((await usersRepository.findByEmail("admin@example.com"))?.role).toBe("admin");
		});
	});

	test("createAdmin refuses a common password before creating the administrator", async () => {
		await withFlag("false", async () => {
			await expect(firstRunSetupService.createAdmin({ ...ADMIN_INPUT, password: "password123", token: null })).rejects.toMatchObject({
				category: "validation",
				code: "auth.weak_password",
			});

			expect(signedUpEmails).toEqual([]);
			expect(await firstRunSetupService.isRequired()).toBe(true);
		});
	});

	test("createAdmin ignores a stale token header when disabled", async () => {
		await withFlag("false", async () => {
			stubSignUp();

			await firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: "garbage-token-value" });

			expect(await firstRunSetupService.getStatus()).toEqual({ required: false, tokenRequired: false });
		});
	});

	test("createAdmin refuses a wrong or missing token when enabled and leaves setup pending", async () => {
		await withFlag("true", () =>
			withToken(TEST_TOKEN, async () => {
				await expect(firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: "wrong-token-0123456789abcdef" })).rejects.toMatchObject({
					category: "forbidden",
					code: "auth.setup_token_invalid",
				});
				await expect(firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: null })).rejects.toMatchObject({
					category: "forbidden",
					code: "auth.setup_token_invalid",
				});

				expect(await firstRunSetupService.isRequired()).toBe(true);
			}),
		);
	});

	test("createAdmin accepts the correct token from a loopback address when enabled", async () => {
		await withFlag("true", () =>
			withToken(TEST_TOKEN, async () => {
				stubSignUp();

				await firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: TEST_TOKEN });

				expect(await firstRunSetupService.getStatus()).toEqual({ required: false, tokenRequired: true });
			}),
		);
	});

	test("createAdmin still refuses once setup is completed", async () => {
		await insertUsers(db.client(), { id: "existing-admin", name: "Existing", email: "existing@example.com", emailVerified: true });

		await withFlag("false", async () => {
			await expect(firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: null })).rejects.toMatchObject({
				category: "conflict",
				code: "auth.setup_completed",
			});
		});
	});
});

describe("firstRunSetupService failed administrator creation", () => {
	test("a failed promotion removes the created account so setup stays required and a retry succeeds", async () => {
		await withFlag("false", async () => {
			stubSignUp();
			const failure = new Error("promotion failed");
			const promote = stubMethod(usersRepository, "promoteToAdmin", () => Promise.reject(failure));

			try {
				await expect(firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: null })).rejects.toBe(failure);
			} finally {
				promote.restore();
			}

			expect(await selectUsers(db.client())).toEqual([]);
			expect(await firstRunSetupService.isRequired()).toBe(true);

			await firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: null });
			expect((await usersRepository.findByEmail(ADMIN_INPUT.email))?.role).toBe("admin");
		});
	});

	test("a sign-up hook failure removes the account that was already written", async () => {
		await withFlag("false", async () => {
			// Better Auth writes the user, then a failing user-created hook turns the response into a 422.
			betterAuthApi.signUpEmail = async (input) => {
				await insertUsers(db.client(), { id: "setup-user", name: input.name, email: input.email, emailVerified: true });

				return new Response(JSON.stringify({ code: "FAILED_TO_CREATE_USER", message: "Failed to create user" }), { status: 422 });
			};

			await expect(firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: null })).rejects.toMatchObject({
				category: "validation",
				code: "auth.request_rejected",
			});

			expect(await selectUsers(db.client())).toEqual([]);
			expect(await firstRunSetupService.isRequired()).toBe(true);
		});
	});

	test("a sign-up that rejects after writing the account removes it", async () => {
		await withFlag("false", async () => {
			const failure = new Error("sign-up transaction failed");
			betterAuthApi.signUpEmail = async (input) => {
				await insertUsers(db.client(), { id: "setup-user", name: input.name, email: input.email, emailVerified: true });
				throw failure;
			};

			await expect(firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: null })).rejects.toBe(failure);

			expect(await selectUsers(db.client())).toEqual([]);
			expect(await firstRunSetupService.isRequired()).toBe(true);
		});
	});
});

describe("firstRunSetupService setup address", () => {
	test.each(["127.0.0.1", "127.255.0.9", "::1", "::ffff:127.0.0.1"])(
		"createAdmin completes setup without a token from the loopback address %s",
		async (clientAddress) => {
			await withFlag("false", async () => {
				stubSignUp();

				await firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: null, clientAddress });

				expect(await firstRunSetupService.getStatus()).toEqual({ required: false, tokenRequired: false });
				expect((await usersRepository.findByEmail(ADMIN_INPUT.email))?.role).toBe("admin");
			});
		},
	);

	test.each(["192.168.1.20", "10.0.0.5", "172.16.0.1", "fd00::1", "fe80::1", "203.0.113.9", "172.32.0.1", "2001:4860:4860::8888", null])(
		"createAdmin refuses setup without a token from the non-loopback address %s and leaves setup pending",
		async (clientAddress) => {
			await withFlag("false", async () => {
				stubSignUp();

				await expect(firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: null, clientAddress })).rejects.toMatchObject({
					category: "forbidden",
					code: "setup.remote_not_allowed",
				});

				expect(await firstRunSetupService.isRequired()).toBe(true);
			});
		},
	);

	test("createAdmin accepts a private-network address when a setup token is enabled and the token matches", async () => {
		await withFlag("true", () =>
			withToken(TEST_TOKEN, async () => {
				stubSignUp();

				await firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: TEST_TOKEN, clientAddress: "192.168.1.20" });

				expect(await firstRunSetupService.getStatus()).toEqual({ required: false, tokenRequired: true });
				expect((await usersRepository.findByEmail(ADMIN_INPUT.email))?.role).toBe("admin");
			}),
		);
	});

	test("createAdmin accepts a remote address when a setup token is enabled and the token matches", async () => {
		await withFlag("true", () =>
			withToken(TEST_TOKEN, async () => {
				stubSignUp();

				await firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: TEST_TOKEN, clientAddress: "203.0.113.9" });

				expect(await firstRunSetupService.getStatus()).toEqual({ required: false, tokenRequired: true });
			}),
		);
	});

	test.each(["192.168.1.20", "203.0.113.9", "100.64.0.9", null])(
		"createAdmin refuses setup without a token when the TCP peer %p is not loopback, even with a loopback client address",
		async (peerAddress) => {
			await withFlag("false", async () => {
				stubSignUp();

				await expect(firstRunSetupService.createAdmin({ ...ADMIN_INPUT, token: null, peerAddress })).rejects.toMatchObject({
					category: "forbidden",
					code: "setup.remote_not_allowed",
				});

				expect(await firstRunSetupService.isRequired()).toBe(true);
			});
		},
	);

	test("createAdmin refuses setup without a token from a same-host proxy that forwards a remote client", async () => {
		await withFlag("false", async () => {
			stubSignUp();

			await expect(
				firstRunSetupService.createAdmin({
					...ADMIN_INPUT,
					token: null,
					clientAddress: "127.0.0.1",
					peerAddress: "127.0.0.1",
					forwardedFor: "203.0.113.9",
				}),
			).rejects.toMatchObject({ category: "forbidden", code: "setup.remote_not_allowed" });

			expect(await firstRunSetupService.isRequired()).toBe(true);
		});
	});

	test("createAdmin accepts setup with a token from a same-host proxy that forwards a remote client", async () => {
		await withFlag("true", () =>
			withToken(TEST_TOKEN, async () => {
				stubSignUp();

				await firstRunSetupService.createAdmin({
					...ADMIN_INPUT,
					token: TEST_TOKEN,
					clientAddress: "203.0.113.9",
					peerAddress: "127.0.0.1",
					forwardedFor: "203.0.113.9",
				});

				expect(await firstRunSetupService.getStatus()).toEqual({ required: false, tokenRequired: true });
			}),
		);
	});
});

describe("firstRunSetupService registration policy", () => {
	beforeEach(async () => {
		await insertUsers(db.client(), { id: "existing-admin", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	});

	test("off refuses registration without calling sign-up", async () => {
		setMode("off");

		await expect(firstRunSetupService.registerUser(NEW_USER)).rejects.toMatchObject({
			category: "forbidden",
			code: "auth.registration_disabled",
		});
		expect(signedUpEmails).toEqual([]);
	});

	test("open allows registration", async () => {
		setMode("open");

		const response = await firstRunSetupService.registerUser(NEW_USER);

		expect(response.status).toBe(200);
		expect(signedUpEmails).toEqual(["new@example.com"]);
	});

	test("domain_allowlist accepts a configured domain case-insensitively and refuses others", async () => {
		setMode("domain_allowlist");
		systemSettingsStore.setRuntimeValue("auth.registrationAllowedDomains", " Example.com , @other.test ");

		const allowed = await firstRunSetupService.registerUser({ ...NEW_USER, email: "student@EXAMPLE.com" });
		await expect(firstRunSetupService.registerUser({ ...NEW_USER, email: "outsider@elsewhere.test" })).rejects.toMatchObject({
			category: "forbidden",
			code: "auth.registration_domain_not_allowed",
		});

		expect(allowed.status).toBe(200);
		expect(signedUpEmails).toEqual(["student@EXAMPLE.com"]);
	});

	test("domain_allowlist fails closed when no domains are configured", async () => {
		setMode("domain_allowlist");
		systemSettingsStore.setRuntimeValue("auth.registrationAllowedDomains", "");

		await expect(firstRunSetupService.registerUser(NEW_USER)).rejects.toMatchObject({
			category: "forbidden",
			code: "auth.registration_domain_not_allowed",
		});
		expect(signedUpEmails).toEqual([]);
	});

	test("legacy allowRegistration opens the default off mode", async () => {
		setMode("off");
		systemSettingsStore.setRuntimeValue("auth.allowRegistration", true);

		const response = await firstRunSetupService.registerUser(NEW_USER);

		expect(response.status).toBe(200);
		expect(signedUpEmails).toEqual(["new@example.com"]);
	});

	test("legacy allowRegistration cannot bypass an explicit invite mode", async () => {
		systemSettingsStore.setRuntimeValue("auth.registrationMode", "invite");
		systemSettingsStore.setRuntimeValue("auth.allowRegistration", true);

		await expect(firstRunSetupService.registerUser(NEW_USER)).rejects.toMatchObject({
			category: "forbidden",
			code: "auth.registration_invite_invalid",
		});
		expect(signedUpEmails).toEqual([]);
	});
});

describe("firstRunSetupService registration invites", () => {
	beforeEach(async () => {
		setMode("invite");
		systemSettingsStore.setRuntimeValue("auth.registrationInviteTtlHours", 1);
		await insertUsers(db.client(), { id: "existing-admin", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	});

	test("invite requires a valid single-use token", async () => {
		const invite = await issueRegistrationInvite();

		await expect(firstRunSetupService.registerUser(NEW_USER)).rejects.toMatchObject({ code: "auth.registration_invite_invalid" });
		await expect(firstRunSetupService.registerUser({ ...NEW_USER, inviteToken: "forged" })).rejects.toMatchObject({
			code: "auth.registration_invite_invalid",
		});
		const response = await firstRunSetupService.registerUser({ ...NEW_USER, inviteToken: invite.token });
		await expect(firstRunSetupService.registerUser({ ...NEW_USER, inviteToken: invite.token })).rejects.toMatchObject({
			code: "auth.registration_invite_invalid",
		});

		expect(response.status).toBe(200);
		expect(signedUpEmails).toEqual(["new@example.com"]);
	});

	test("invite refuses an expired token", async () => {
		const expired = await issueRegistrationInvite(Date.now() - 2 * HOUR);

		await expect(firstRunSetupService.registerUser({ ...NEW_USER, inviteToken: expired.token })).rejects.toMatchObject({
			code: "auth.registration_invite_invalid",
		});
		expect(signedUpEmails).toEqual([]);
	});

	test("a successful registration records the account that consumed the invite", async () => {
		const invite = await issueRegistrationInvite();
		betterAuthApi.signUpEmail = async (input) => {
			await insertUsers(db.client(), { id: "invited-user", name: input.name, email: input.email, emailVerified: true });

			return new Response(JSON.stringify({ token: null }), { status: 200 });
		};

		await firstRunSetupService.registerUser({ ...NEW_USER, inviteToken: invite.token });

		const [row] = await selectRegistrationInvites(db.client());
		expect(row).toMatchObject({ consumedByUserId: "invited-user" });
	});

	test("a failed sign-up releases the invite so a retry can succeed", async () => {
		const invite = await issueRegistrationInvite();
		const failure = new Error("sign-up failed");
		betterAuthApi.signUpEmail = () => Promise.reject(failure);

		await expect(firstRunSetupService.registerUser({ ...NEW_USER, inviteToken: invite.token })).rejects.toBe(failure);

		const [released] = await selectRegistrationInvites(db.client());
		expect(released?.consumedAt).toBeNull();

		betterAuthApi.signUpEmail = async (input) => {
			await insertUsers(db.client(), { id: "retry-user", name: input.name, email: input.email, emailVerified: true });

			return new Response(JSON.stringify({ token: null }), { status: 200 });
		};
		const response = await firstRunSetupService.registerUser({ ...NEW_USER, inviteToken: invite.token });

		expect(response.status).toBe(200);
		const [retried] = await selectRegistrationInvites(db.client());
		expect(retried).toMatchObject({ consumedByUserId: "retry-user" });
	});
});

describe("registration invite storage", () => {
	test("stores only the SHA-256 hash of an issued token", async () => {
		const invite = await issueRegistrationInvite();

		const [row] = await selectRegistrationInvites(db.client());
		expect(row?.tokenHash).toBe(hashToken(invite.token));
		expect(row?.tokenHash).not.toBe(invite.token);
	});

	test("records the administrator who issued the invite", async () => {
		await issueRegistrationInvite(Date.now(), "admin-1");

		const [row] = await selectRegistrationInvites(db.client());
		expect(row?.createdByUserId).toBe("admin-1");
	});

	test("an issued invite is consumable through a fresh repository instance", async () => {
		const invite = await issueRegistrationInvite();
		const freshRepository = createRegistrationInvitesRepository();

		const reservation = await freshRepository.consume(hashToken(invite.token), new Date());

		expect(reservation?.id).toBe(invite.id);
	});

	test("issuing an invite prunes the expired ones", async () => {
		const repository = createRegistrationInvitesRepository();
		const now = Date.now();
		const expiredHash = hashToken("expired-invite");
		await repository.create({ tokenHash: expiredHash, expiresAt: new Date(now - HOUR) });

		await issueRegistrationInvite(now);

		const rows = await selectRegistrationInvites(db.client());
		expect(rows.some((row) => row.tokenHash === expiredHash)).toBe(false);
	});

	test("refuses to issue an invite past the active cap", async () => {
		const repository = createRegistrationInvitesRepository();
		const now = Date.now();
		for (let index = 0; index < MAX_ACTIVE_INVITES; index += 1) {
			await repository.create({ tokenHash: hashToken(`active-${index}`), expiresAt: new Date(now + HOUR) });
		}

		await expect(issueRegistrationInvite(now)).rejects.toMatchObject({
			category: "too_many_requests",
			code: "auth.registration_invite_limit",
		});
	});
});

async function withPublicUrl(url: string | undefined, run: () => Promise<void>): Promise<void> {
	const previous = env.APP_PUBLIC_URL;
	env.APP_PUBLIC_URL = url;

	try {
		await run();
	} finally {
		env.APP_PUBLIC_URL = previous;
	}
}

describe("firstRunSetupService LAN access", () => {
	test("lists the LAN addresses and discovery state while setup is required and no public URL is set", async () => {
		await withPublicUrl(undefined, async () => {
			const status = await firstRunSetupService.getStatus(() => ({
				lanAddresses: ["http://192.168.1.10:3030", "http://10.0.0.5:3030"],
				lanEndpoints: [
					{ url: "http://192.168.1.10:3030", address: "192.168.1.10", family: "IPv4", interface: "eth0", label: "eth0 (IPv4)" },
					{ url: "http://10.0.0.5:3030", address: "10.0.0.5", family: "IPv4", interface: "eth1", label: "eth1 (IPv4)" },
				],
				discoveryEnabled: true,
			}));

			expect(status).toEqual({
				required: true,
				tokenRequired: false,
				lanAddresses: ["http://192.168.1.10:3030", "http://10.0.0.5:3030"],
				lanEndpoints: [
					{ url: "http://192.168.1.10:3030", address: "192.168.1.10", family: "IPv4", interface: "eth0", label: "eth0 (IPv4)" },
					{ url: "http://10.0.0.5:3030", address: "10.0.0.5", family: "IPv4", interface: "eth1", label: "eth1 (IPv4)" },
				],
				discoveryEnabled: true,
			});
		});
	});

	test("leaves the LAN addresses out while a public URL is set", async () => {
		await withPublicUrl("https://reelvault.example", async () => {
			const status = await firstRunSetupService.getStatus(() => ({
				lanAddresses: ["http://192.168.1.10:3030"],
				lanEndpoints: [],
				discoveryEnabled: true,
			}));

			expect(status).toEqual({ required: true, tokenRequired: false });
		});
	});

	test("leaves the LAN addresses out once setup is complete", async () => {
		await insertUsers(db.client(), { id: "existing-admin", name: "Existing", email: "existing@example.com", emailVerified: true });

		await withPublicUrl(undefined, async () => {
			const status = await firstRunSetupService.getStatus(() => ({
				lanAddresses: ["http://192.168.1.10:3030"],
				lanEndpoints: [],
				discoveryEnabled: true,
			}));

			expect(status).toEqual({ required: false, tokenRequired: false });
		});
	});
});
