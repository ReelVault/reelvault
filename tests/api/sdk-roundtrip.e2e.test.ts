import { expect, test } from "bun:test";

import { ReelVaultClient } from "@reelvault/sdk/client";

import { createLiveAccount, startLiveServer } from "../helpers/live-server.helper";
import { prepareSecuritySuite } from "../security/security.helper";

// The dev SDK is linked into node_modules; this is the one place the shipped
// client talks to the real server instead of a scripted fetcher.
prepareSecuritySuite();

test("the SDK client reads the signed-in account from the live server", async () => {
	const account = await createLiveAccount();
	const server = await startLiveServer();
	try {
		const client = new ReelVaultClient({
			baseUrl: server.baseUrl,
			headers: { cookie: account.cookie },
			// The session cookie travels in the header; there is no browser cookie jar to include.
			credentials: "omit",
		});

		const me = await client.me.get();

		expect(me.user?.email).toBe(account.email);
		expect(me.session?.userId).toBe(account.userId);
	} finally {
		await server.stop();
	}
}, 30_000);
