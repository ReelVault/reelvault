import { afterEach, describe, expect, it } from "bun:test";
import { rejectPluginHook } from "@reelvault/sdk/plugin";
import { insertVerifiedUser } from "../helpers/rows.fixture";
import { useTestDatabase } from "../helpers/test-database.helper";
import { waitFor } from "../helpers/wait.helper";

const { pluginHookBus } = await import("@/system/extensions/plugin.hooks");
const { pluginEventBus } = await import("@/system/extensions/plugin.events");
const { runBeforeUserRegister, runBeforeUserCreate } = await import("@/services/auth/auth.hooks");
const { afterSessionLogin, beforeSessionLogin } = await import("@/services/auth/auth.hooks");

const db = useTestDatabase();

const unsubscribers: Array<() => void> = [];

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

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

		await afterSessionLogin({ userId: "user-1", path: "/sign-in/email", headers: undefined });
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ userId: "user-1", method: "password" }]);
	});
});
