import { expect, test } from "bun:test";

import { createOTP } from "@better-auth/utils/otp";
import { symmetricEncrypt } from "better-auth/crypto";
import { eq } from "drizzle-orm";

import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { usersRepository } from "@/repositories/users/users.repository";
import { twoFactorService } from "@/services/auth/two-factor/two-factor.service";

import { prepareSecuritySuite } from "./security.helper";

// Better Auth writes to the shared test database and issues the two-factor
// challenge itself, so this suite runs the real sign-in flow.
prepareSecuritySuite();

const TOTP_SECRET = "JBSWY3DPEHPK3PXP";

/** Signs in with the password and returns the cookie pair of the issued two-factor challenge. */
async function beginChallenge(email: string, password: string): Promise<string> {
	const response = await betterAuthApi.signInEmail({ email, password });

	expect(await response.json()).toMatchObject({ twoFactorRedirect: true });
	const pair = response.headers
		.getSetCookie()
		.find((cookie) => cookie.includes("two_factor="))
		?.split(";")[0]
		?.trim();
	if (!pair) throw new Error("Better Auth issued no two-factor challenge cookie");

	return pair;
}

test("a code that completed sign-in is refused when a new challenge presents it again", async () => {
	const email = `two-factor-code-${crypto.randomUUID()}@example.com`;
	const password = "two-factor-password";
	await betterAuthApi.signUpEmail({ name: "Two Factor Code", email, password });
	const user = await usersRepository.findByEmail(email);
	if (!user) throw new Error("The signed-up user was not stored");
	const client = databaseFactory.getClient();

	try {
		await client.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, user.id));
		const ctx = await auth.$context;
		const secret = await symmetricEncrypt({ key: ctx.secretConfig, data: TOTP_SECRET });
		await client.insert(schema.twoFactors).values({ userId: user.id, secret, backupCodes: "[]" });

		const code = await createOTP(TOTP_SECRET).totp();
		const firstChallenge = await beginChallenge(email, password);
		const firstHeaders = new Headers({ cookie: firstChallenge, "x-reelvault-client-ip": "203.0.113.9" });
		expect((await twoFactorService.verifyTotp(firstHeaders, code)).status).toBe(200);

		const secondChallenge = await beginChallenge(email, password);
		const secondHeaders = new Headers({ cookie: secondChallenge, "x-reelvault-client-ip": "203.0.113.9" });
		await expect(twoFactorService.verifyTotp(secondHeaders, code)).rejects.toMatchObject({
			category: "unauthorized",
			code: "auth.two_factor.invalid_code",
		});
	} finally {
		await client.delete(schema.twoFactors).where(eq(schema.twoFactors.userId, user.id));
		await client.delete(schema.sessions).where(eq(schema.sessions.userId, user.id));
		await client.delete(schema.users).where(eq(schema.users.id, user.id));
	}
});
