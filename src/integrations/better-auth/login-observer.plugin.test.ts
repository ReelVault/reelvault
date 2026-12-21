import { beforeEach, expect, test } from "bun:test";

import { type AuthSessionPort, wireAuthSession } from "./better-auth.ports";
import { notifyCompletedLogin } from "./login-observer.plugin";

const announced: Array<{ userId: string; path: string | undefined; headers: Headers | undefined }> = [];

const noop = (): Promise<void> => Promise.resolve();

const capturingPort: AuthSessionPort = {
	onSessionCreating: noop,
	onSessionCreated: noop,
	onLoginCompleted: (login) => {
		announced.push(login);

		return Promise.resolve();
	},
};

wireAuthSession(capturingPort);

beforeEach(() => {
	announced.length = 0;
});

test("announces a login whose session survived the endpoint", async () => {
	const headers = new Headers({ "user-agent": "ReelVault TV" });

	await notifyCompletedLogin({ context: { newSession: { user: { id: "user-1" } } }, path: "/two-factor/verify-totp", headers });

	expect(announced).toEqual([{ userId: "user-1", path: "/two-factor/verify-totp", headers }]);
});

test("stays silent while a two-factor challenge discarded the temporary session", async () => {
	await notifyCompletedLogin({ context: { newSession: null }, path: "/sign-in/email", headers: new Headers() });

	expect(announced).toEqual([]);
});
