import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { usersRepository } from "@/repositories/users/users.repository";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";
import { stubMethod } from "../helpers/method-stub.helper";
import { prepareSecuritySuite } from "../security/security.helper";

// Better Auth writes to the shared test database, and the two-factor challenge is
// created by its own sign-in endpoint, so this suite runs the real flow.
prepareSecuritySuite();

const unsubscribers: Array<() => void> = [];

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

describe("beforeUserLogin hook on a two-factor sign-in", () => {
	test("runs on the first step, before the TOTP challenge", async () => {
		const email = `two-factor-${crypto.randomUUID()}@example.com`;
		const password = "two-factor-password";
		await betterAuthApi.signUpEmail({ name: "Two Factor", email, password });
		const user = await usersRepository.findByEmail(email);
		if (!user) throw new Error("The signed-up user was not stored");
		const client = databaseFactory.getClient();
		await client.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, user.id));
		await client.insert(schema.twoFactors).values({ userId: user.id, secret: "JBSWY3DPEHPK3PXP", backupCodes: "[]" });

		const methods: string[] = [];
		unsubscribers.push(
			pluginHookBus.register("login-plugin", "beforeUserLogin", ({ candidate }) => {
				methods.push(candidate.method);
				return undefined;
			}),
		);
		const publishedEvents: string[] = [];
		const publishStub = stubMethod(pluginEventBus, "publish", (event: string) => {
			publishedEvents.push(event);
		});

		try {
			const response = await betterAuthApi.signInEmail({ email, password });

			expect(await response.json()).toMatchObject({ twoFactorRedirect: true });
			expect(methods).toEqual(["password"]);
			// The challenge's temporary session is discarded: announcing it as a login
			// would tell plugins about a sign-in that never completed.
			expect(publishedEvents).not.toContain("user.logged-in");
		} finally {
			publishStub.restore();
			await client.delete(schema.users).where(eq(schema.users.id, user.id));
		}
	});
});
