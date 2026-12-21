import { expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { systemSettingsStore } from "@/config/system-settings.store";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { usersRepository } from "@/repositories/users/users.repository";
import { firstRunSetupService } from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";
import { sessionResolver } from "@/services/auth/sessions/session-resolver.service";

import { prepareSecuritySuite } from "./security.helper";

// Better Auth owns the session row, so this suite exercises the real sign-up and
// session lookup instead of stubbing getSession.
prepareSecuritySuite();

function sessionCookieFrom(response: Response): { name: string; value: string } {
	for (const setCookie of response.headers.getSetCookie()) {
		const pair = setCookie.split(";")[0]?.trim() ?? "";
		const separator = pair.indexOf("=");
		if (separator < 1) continue;
		const name = pair.slice(0, separator);
		if (!name.includes("session_token")) continue;

		return { name, value: pair.slice(separator + 1) };
	}
	throw new Error("Better Auth issued no session cookie");
}

test("registration refused by the two-factor policy leaves no user or session", async () => {
	systemSettingsStore.setRuntimeValue("auth.enforceTwoFactor", false);
	systemSettingsStore.setRuntimeValue("auth.twoFactorMode", "all");
	systemSettingsStore.setRuntimeValue("auth.twoFactorEnrollmentGraceDays", 0);
	systemSettingsStore.setRuntimeValue("auth.registrationMode", "open");
	const email = `enforced-sign-up-${crypto.randomUUID()}@example.com`;
	const existingId = `existing-${crypto.randomUUID()}`;
	const client = databaseFactory.getClient();
	await client.insert(schema.users).values({
		id: existingId,
		name: "Existing",
		email: `${existingId}@example.com`,
		emailVerified: true,
	});

	try {
		await expect(
			firstRunSetupService.registerUser({ name: "Enforced Sign Up", email, password: "enforced-sign-up-password" }),
		).rejects.toMatchObject({ code: "auth.two_factor_required" });

		expect(await usersRepository.findByEmail(email)).toBeUndefined();
	} finally {
		systemSettingsStore.clearRuntimeValues();
		const user = await usersRepository.findByEmail(email);
		if (user) {
			await client.delete(schema.sessions).where(eq(schema.sessions.userId, user.id));
			await client.delete(schema.users).where(eq(schema.users.id, user.id));
		}
		await client.delete(schema.users).where(eq(schema.users.id, existingId));
	}
});

test("a real Better Auth session idle past the account timeout stops resolving and is deleted", async () => {
	const email = `idle-policy-${crypto.randomUUID()}@example.com`;
	const password = "idle-policy-password";
	const signUp = await betterAuthApi.signUpEmail({ name: "Idle Policy", email, password });
	expect(signUp.status).toBe(200);
	const cookie = sessionCookieFrom(signUp);
	const user = await usersRepository.findByEmail(email);
	if (!user) throw new Error("The signed-up user was not stored");
	const client = databaseFactory.getClient();

	try {
		await client.update(schema.users).set({ sessionIdleSeconds: 120, sessionLifetimeSeconds: 3_600 }).where(eq(schema.users.id, user.id));
		const [session] = await client.select().from(schema.sessions).where(eq(schema.sessions.userId, user.id));
		if (!session) throw new Error("No session row was stored");
		await client
			.update(schema.sessions)
			.set({ updatedAt: new Date(Date.now() - 10 * 60_000) })
			.where(eq(schema.sessions.id, session.id));
		invalidateSessionCache();

		const headers = new Headers({ cookie: `${cookie.name}=${cookie.value}` });
		const resolved = await sessionResolver.fromSessionCookie(
			new Request("http://localhost/v1/me", { headers }),
			undefined,
			undefined,
			cookie.value,
		);

		expect(resolved).toEqual({ user: null, session: null, profile: null });
		expect(await client.select().from(schema.sessions).where(eq(schema.sessions.id, session.id))).toEqual([]);
	} finally {
		await client.delete(schema.sessions).where(eq(schema.sessions.userId, user.id));
		await client.delete(schema.users).where(eq(schema.users.id, user.id));
	}
});
