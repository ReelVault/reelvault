import { afterEach, describe, expect, it } from "bun:test";

import { rejectPluginHook } from "@reelvault/sdk/plugin";

import { stubMethod } from "../helpers/method-stub.helper";
import { insertUsers, insertVerifiedUser } from "../helpers/rows.fixture";
import { useTestDatabase } from "../helpers/test-database.helper";
import { waitFor } from "../helpers/wait.helper";

const { pluginHookBus } = await import("@/system/extensions/plugin.hooks");
const { pluginEventBus } = await import("@/system/extensions/plugin.events");
const { runBeforeUserRegister, runBeforeUserCreate } = await import("@/services/auth/auth.hooks");
const { beforeSessionLogin, onLoginCompleted } = await import("@/services/auth/auth.hooks");
const { usersRepository } = await import("@/repositories/users/users.repository");

const db = useTestDatabase();

const unsubscribers: Array<() => void> = [];
const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

/** Delegates to the real repository while recording lookups, so a skipped lookup is directly observable. */
function countingUserLookups() {
	const realFindById = usersRepository.findById.bind(usersRepository);
	const lookups = stubMethod(usersRepository, "findById", (userId: Parameters<typeof realFindById>[0]) => realFindById(userId));
	stubs.push(lookups);

	return lookups;
}

function registrationRequest(headers: Record<string, string>): Request {
	return new Request("http://localhost/v1/auth/register", { method: "POST", headers });
}

describe("beforeUserRegister hook on self-registration", () => {
	it("registers the email and name a hook returns", async () => {
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserRegister", ({ candidate }) => ({
				...candidate,
				email: "viewer@example.com",
				name: "Viewer",
			})),
		);

		const account = await runBeforeUserRegister({
			email: "Viewer@Example.com",
			name: "viewer-name",
			request: registrationRequest({}),
		});

		expect(account).toEqual({ email: "viewer@example.com", name: "Viewer" });
	});

	it("withholds the cookie and authorization headers from the hook", async () => {
		const seen: Array<Record<string, string>> = [];
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserRegister", ({ candidate }) => {
				seen.push(candidate.headers);
				return undefined;
			}),
		);

		await runBeforeUserRegister({
			email: "viewer@example.com",
			name: "Viewer",
			request: registrationRequest({
				cookie: "session=secret",
				authorization: "Bearer secret",
				"x-registration-invite": "invite-code",
			}),
		});

		expect(seen).toEqual([{ "x-registration-invite": "invite-code" }]);
	});

	it("passes the stamped client address and visible headers to the registration hook", async () => {
		const seen: Array<{ email: string; name: string; ip: string | null; headers: Record<string, string> }> = [];
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserRegister", ({ candidate }) => {
				seen.push({ email: candidate.email, name: candidate.name, ip: candidate.ip, headers: candidate.headers });
				return undefined;
			}),
		);

		await runBeforeUserRegister({
			email: "viewer@example.com",
			name: "Viewer",
			request: registrationRequest({
				"x-reelvault-client-ip": "192.0.2.10",
				"x-registration-invite": "invite-code",
				"user-agent": "ReelVault Test/1.0",
			}),
		});

		expect(seen).toEqual([
			{
				email: "viewer@example.com",
				name: "Viewer",
				ip: "192.0.2.10",
				headers: {
					"x-reelvault-client-ip": "192.0.2.10",
					"x-registration-invite": "invite-code",
					"user-agent": "ReelVault Test/1.0",
				},
			},
		]);
	});

	it("passes a null client address to the registration hook when only a forwarded address is present", async () => {
		const seen: Array<{ ip: string | null; headers: Record<string, string> }> = [];
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserRegister", ({ candidate }) => {
				seen.push({ ip: candidate.ip, headers: candidate.headers });
				return undefined;
			}),
		);

		await runBeforeUserRegister({
			email: "viewer@example.com",
			name: "Viewer",
			request: registrationRequest({ "x-forwarded-for": "198.51.100.4, 203.0.113.9", "x-real-ip": "198.51.100.4" }),
		});

		expect(seen).toEqual([{ ip: null, headers: { "x-forwarded-for": "198.51.100.4, 203.0.113.9", "x-real-ip": "198.51.100.4" } }]);
	});
});

describe("beforeUserRegister hook refusals and the unregistered path", () => {
	it("returns the submitted email and name when no registration hook is registered", async () => {
		const account = await runBeforeUserRegister({
			email: "viewer@example.com",
			name: "Viewer",
			request: registrationRequest({
				cookie: "session=secret",
				"x-reelvault-client-ip": "192.0.2.10",
			}),
		});

		expect(account).toEqual({ email: "viewer@example.com", name: "Viewer" });
	});

	it("refuses a registration whose email is not an address when no registration hook is registered", async () => {
		await expect(runBeforeUserRegister({ email: "not-an-email", name: "Viewer", request: registrationRequest({}) })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
			params: { hook: "beforeUserRegister", field: "email" },
		});
	});

	it("refuses a registration whose name is too short when no registration hook is registered", async () => {
		await expect(
			runBeforeUserRegister({ email: "viewer@example.com", name: "ab", request: registrationRequest({}) }),
		).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
			params: { hook: "beforeUserRegister", field: "name" },
		});
	});

	it("refuses a hook that returns an email which is not an email address", async () => {
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserRegister", ({ candidate }) => ({ ...candidate, email: "not-an-email" })),
		);

		await expect(
			runBeforeUserRegister({ email: "viewer@example.com", name: "Viewer", request: registrationRequest({}) }),
		).rejects.toMatchObject({ category: "validation", code: "plugin.hook_candidate_invalid" });
	});

	it("refuses a hook that changes the request headers", async () => {
		unsubscribers.push(pluginHookBus.register("account-plugin", "beforeUserRegister", ({ candidate }) => ({ ...candidate, headers: {} })));

		await expect(
			runBeforeUserRegister({ email: "viewer@example.com", name: "Viewer", request: registrationRequest({ "x-a": "1" }) }),
		).rejects.toMatchObject({ category: "validation", code: "plugin.hook_candidate_invalid" });
	});

	it("surfaces a registration rejection as plugin.hook_rejected", async () => {
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserRegister", () => {
				rejectPluginHook("invitation code required");
			}),
		);

		await expect(
			runBeforeUserRegister({ email: "viewer@example.com", name: "Viewer", request: registrationRequest({}) }),
		).rejects.toMatchObject({ category: "forbidden", code: "plugin.hook_rejected" });
	});
});

describe("beforeUserCreate hook on administrator account creation", () => {
	it("creates the account with the name and role a hook returns", async () => {
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserCreate", ({ candidate }) => ({ ...candidate, name: "Reviewer", role: "admin" })),
		);

		const account = await runBeforeUserCreate({ email: "reviewer@example.com", name: "reviewer", role: "user" });

		expect(account).toEqual({ name: "Reviewer", role: "admin" });
	});

	it("refuses a hook that changes the email of the account", async () => {
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserCreate", ({ candidate }) => ({ ...candidate, email: "other@example.com" })),
		);

		await expect(runBeforeUserCreate({ email: "reviewer@example.com", name: "Reviewer", role: "user" })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
		});
	});

	it("refuses a hook that empties the account name", async () => {
		unsubscribers.push(pluginHookBus.register("account-plugin", "beforeUserCreate", ({ candidate }) => ({ ...candidate, name: "" })));

		await expect(runBeforeUserCreate({ email: "reviewer@example.com", name: "Reviewer", role: "user" })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
		});
	});
});

describe("beforeUserLogin hook on a password sign-in", () => {
	it("refuses the sign-in when the hook rejects it", async () => {
		await insertVerifiedUser(db.client(), "user-1", "Viewer");
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserLogin", () => {
				rejectPluginHook("sign-in outside allowed hours");
			}),
		);

		await expect(beforeSessionLogin({ userId: "user-1", path: "/sign-in/email", headers: undefined })).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
		});
	});

	it("ignores a value the login hook returns", async () => {
		await insertVerifiedUser(db.client(), "user-1", "Viewer");
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserLogin", ({ candidate }) => ({ ...candidate, email: "changed@example.com" })),
		);

		await expect(beforeSessionLogin({ userId: "user-1", path: "/sign-in/email", headers: undefined })).resolves.toBeUndefined();
	});

	it("skips the user lookup before a password sign-in when no login hook is registered", async () => {
		await insertVerifiedUser(db.client(), "user-1", "Viewer");
		const lookups = countingUserLookups();

		await expect(beforeSessionLogin({ userId: "user-1", path: "/sign-in/email", headers: undefined })).resolves.toBeUndefined();
		expect(lookups.calls).toEqual([]);
	});

	it("skips the temporary two-factor password session and runs once for the completed challenge", async () => {
		await insertUsers(db.client(), {
			id: "user-2fa",
			name: "Two Factor",
			email: "two-factor@example.com",
			emailVerified: true,
			twoFactorEnabled: true,
		});
		const methods: string[] = [];
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserLogin", ({ candidate }) => {
				methods.push(candidate.method);
				return undefined;
			}),
		);

		await expect(beforeSessionLogin({ userId: "user-2fa", path: "/sign-in/email", headers: undefined })).resolves.toBeUndefined();
		expect(methods).toEqual([]);
		await expect(beforeSessionLogin({ userId: "user-2fa", path: "/two-factor/verify-totp", headers: undefined })).resolves.toBeUndefined();
		expect(methods).toEqual(["password"]);
	});

	it("passes the stored user to the login hook before a two-factor verification", async () => {
		await insertVerifiedUser(db.client(), "user-1", "Viewer");
		const lookups = countingUserLookups();
		const seen: Array<{ userId: string; email: string; ip: string | null; method: string }> = [];
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserLogin", ({ candidate }) => {
				seen.push({ userId: candidate.userId, email: candidate.email, ip: candidate.ip, method: candidate.method });
				return undefined;
			}),
		);

		await expect(beforeSessionLogin({ userId: "user-1", path: "/two-factor/verify-totp", headers: undefined })).resolves.toBeUndefined();
		expect(seen).toEqual([{ userId: "user-1", email: "user-1@example.com", ip: null, method: "password" }]);
		expect(lookups.calls).toEqual([["user-1"]]);
	});

	it("does not run the login hook for a session created by sign-up", async () => {
		await insertVerifiedUser(db.client(), "user-1", "Viewer");
		unsubscribers.push(
			pluginHookBus.register("account-plugin", "beforeUserLogin", () => {
				rejectPluginHook("sign-in refused");
			}),
		);

		await expect(beforeSessionLogin({ userId: "user-1", path: "/sign-up/email", headers: undefined })).resolves.toBeUndefined();
	});
});

describe("user.logged-in event", () => {
	it("announces a password login with its user and method", async () => {
		const received: Array<{ userId: string; method: string }> = [];
		unsubscribers.push(
			pluginEventBus.on("event-observer", "user.logged-in", (payload) => {
				received.push({ userId: payload.userId, method: payload.method });
			}),
		);

		await onLoginCompleted({ userId: "user-1", path: "/sign-in/email", headers: undefined });
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ userId: "user-1", method: "password" }]);
	});

	it("announces nothing for an endpoint that is not a login", async () => {
		const received: string[] = [];
		unsubscribers.push(
			pluginEventBus.on("event-observer", "user.logged-in", (payload) => {
				received.push(payload.userId);
			}),
		);

		await onLoginCompleted({ userId: "user-1", path: "/sign-up/email", headers: undefined });

		expect(received).toEqual([]);
	});
});
