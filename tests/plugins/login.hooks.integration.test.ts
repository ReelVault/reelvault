import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { eq } from "drizzle-orm";

import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { usersRepository } from "@/repositories/users/users.repository";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";

import { stubMethod } from "../helpers/method-stub.helper";
import { selectAdminAuditLogs } from "../helpers/rows.fixture";
import { waitFor } from "../helpers/wait.helper";
import { prepareSecuritySuite } from "../security/security.helper";

// Better Auth writes to the shared test database, and the two-factor challenge is
// created by its own sign-in endpoint, so this suite runs the real flow.
prepareSecuritySuite();

const unsubscribers: Array<() => void> = [];

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

const EXPIRED_COOKIE = /max-age=0/i;
const TRAILING_BASE32_PADDING = /=+$/;

/** Every cookie a response sets that is not being expired, as one Cookie header. */
function cookieHeadersOf(response: Response): Headers {
	const pairs = response.headers
		.getSetCookie()
		.filter((cookie) => !EXPIRED_COOKIE.test(cookie))
		.map((cookie) => cookie.split(";")[0] ?? "")
		.filter((pair) => pair.length > 0 && !pair.endsWith("="));

	return new Headers({ cookie: pairs.join("; ") });
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(input: string): Buffer {
	let bits = 0;
	let value = 0;
	const bytes: number[] = [];
	for (const char of input.replace(TRAILING_BASE32_PADDING, "").toUpperCase()) {
		const index = BASE32_ALPHABET.indexOf(char);
		if (index === -1) throw new Error(`Invalid base32 character: ${char}`);
		value = (value << 5) | index;
		bits += 5;
		if (bits >= 8) {
			bytes.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}

	return Buffer.from(bytes);
}

/** RFC 6238 (SHA-1, 6 digits, 30 s) computed here, not with the verifier's own helper. */
function totpCode(secret: string, atMs: number = Date.now()): string {
	const counter = Math.floor(atMs / 1000 / 30);
	const message = Buffer.alloc(8);
	message.writeBigUInt64BE(BigInt(counter));
	const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
	const offset = (digest.at(-1) ?? 0) & 0x0f;
	const binary =
		((digest[offset] ?? 0) & 0x7f) * 0x1000000 +
		((digest[offset + 1] ?? 0) << 16) +
		((digest[offset + 2] ?? 0) << 8) +
		(digest[offset + 3] ?? 0);

	return String(binary % 1_000_000).padStart(6, "0");
}

describe("beforeUserLogin hook on a two-factor sign-in", () => {
	test("waits for the completed challenge instead of running on the temporary session", async () => {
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
			expect(methods).toEqual([]);
			// The challenge's temporary session is discarded: announcing it as a login
			// would tell plugins about a sign-in that never completed.
			expect(publishedEvents).not.toContain("user.logged-in");
		} finally {
			publishStub.restore();
			await client.delete(schema.users).where(eq(schema.users.id, user.id));
		}
	});
});

describe("login announcement of a completed two-factor sign-in", () => {
	test("announces one verified challenge exactly once, with one audit row", async () => {
		const email = `two-factor-complete-${crypto.randomUUID()}@example.com`;
		const password = "two-factor-password";
		await betterAuthApi.signUpEmail({ name: "Two Factor", email, password });
		const user = await usersRepository.findByEmail(email);
		if (!user) throw new Error("The signed-up user was not stored");

		// Enroll through the real endpoint so the stored TOTP secret is sealed the way the verifier expects.
		const enrollmentSignIn = await betterAuthApi.signInEmail({ email, password });
		const enrollment = await betterAuthApi.enableTwoFactor({ password, headers: cookieHeadersOf(enrollmentSignIn) });
		if (!enrollment.ok) throw new Error(`Two-factor enrollment failed (${enrollment.status}): ${await enrollment.text()}`);
		const { totpURI, backupCodes } = (await enrollment.json()) as { totpURI: string; backupCodes: string[] };
		const secret = new URL(totpURI).searchParams.get("secret");
		if (!secret) throw new Error("The enrollment did not return a TOTP secret");

		try {
			// The enable endpoint stores an unverified secret; verifying a code turns 2FA on.
			const enrollmentCheck = await betterAuthApi.verifyTotp({ code: totpCode(secret), headers: cookieHeadersOf(enrollmentSignIn) });
			expect(enrollmentCheck.ok).toBeTrue();

			const challenge = await betterAuthApi.signInEmail({ email, password });
			expect(await challenge.clone().json()).toMatchObject({ twoFactorRedirect: true });

			const loginAuditRows = async () =>
				(await selectAdminAuditLogs(databaseFactory.getClient())).filter((row) => row.resourceType === "auth.login").length;
			// Verifying the enrollment code is itself announced (pre-existing quirk), so the
			// completion is measured as one new row on top of whatever came before it.
			const auditBaseline = await loginAuditRows();
			const announced: string[] = [];
			const loginMethods: string[] = [];
			unsubscribers.push(
				pluginHookBus.register("login-plugin", "beforeUserLogin", ({ candidate }) => {
					loginMethods.push(candidate.method);
					return undefined;
				}),
			);
			const publishStub = stubMethod(pluginEventBus, "publish", (event: string) => {
				announced.push(event);
			});
			try {
				expect(loginMethods).toEqual([]);
				// A backup code completes the challenge, so the announcement is counted for one login.
				const verified = await betterAuthApi.verifyBackupCode({ code: backupCodes[0] ?? "", headers: cookieHeadersOf(challenge) });

				expect(verified.ok).toBeTrue();
				expect(loginMethods).toEqual(["password"]);
				expect(announced.filter((event) => event === "user.logged-in")).toHaveLength(1);
				await waitFor(async () => (await loginAuditRows()) === auditBaseline + 1);
				expect(await loginAuditRows()).toBe(auditBaseline + 1);
			} finally {
				publishStub.restore();
			}
		} finally {
			await databaseFactory.getClient().delete(schema.users).where(eq(schema.users.id, user.id));
		}
	});
});
