import { makeSignature } from "better-auth/crypto";

import { constantTimeEquals } from "@/utils/crypto/crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { auth } from "./better-auth.config";
import { withAuthFailures } from "./better-auth.failures";
import { getOrSetSession, invalidateSessionCache } from "./better-auth.session-cache";

interface SignUpInput {
	name: string;
	email: string;
	password: string;
	headers?: Headers | undefined;
}

interface CreateUserInput {
	name: string;
	email: string;
	password: string;
	role: "admin" | "user";
	headers: Headers;
}

/** Runs an auth mutation and drops cached session verifications once it has succeeded. */
async function mutateAuth<T>(operation: () => Promise<T>): Promise<T> {
	const result = await operation();
	invalidateSessionCache();

	return result;
}

/**
 * Integration adapter for the better-auth server API. Application use cases call
 * this instead of `auth.api.*` directly, so better-auth stays in the
 * infrastructure layer.
 */
export const betterAuthApi = {
	async getSession(input: { headers: Headers; query: { disableCookieCache: boolean; disableRefresh?: boolean | undefined } }) {
		return await auth.api.getSession(input);
	},

	/** The signed-in account behind `headers`, read through the 5 s session cache. */
	async getSessionUserId(headers: Headers): Promise<string | null> {
		return (await readSessionIdentity(headers))?.userId ?? null;
	},

	/** The signed-in account and auth session behind `headers`, read through the 5 s session cache. */
	async getSessionIdentity(headers: Headers): Promise<{ userId: string; sessionId: string } | null> {
		return await readSessionIdentity(headers);
	},

	/** Hashes a password through Better Auth's configured account password hasher (account recovery writes it directly). */
	async hashPassword(password: string): Promise<string> {
		const ctx = await auth.$context;

		return await ctx.password.hash(password);
	},

	/** Confirms the signed-in account's current password through Better Auth's verify-password endpoint. */
	async verifyCurrentPassword(input: { password: string; headers: Headers }): Promise<boolean> {
		try {
			const result = await withAuthFailures(
				async () => await auth.api.verifyPassword({ body: { password: input.password }, headers: input.headers }),
				"auth.invalid_current_password",
			);

			return result.status;
		} catch (error) {
			if (error instanceof DomainError && error.code === "auth.invalid_current_password") return false;
			throw error;
		}
	},

	async signUpEmail(input: SignUpInput): Promise<Response> {
		const { headers, ...body } = input;

		return await auth.api.signUpEmail({ body, headers, asResponse: true });
	},

	async signInEmail(input: { email: string; password: string; headers?: Headers | undefined }): Promise<Response> {
		const { headers, ...body } = input;

		return await auth.api.signInEmail({ body, headers, asResponse: true });
	},

	async signOut(headers: Headers): Promise<Response> {
		return await mutateAuth(async () => await auth.api.signOut({ headers, asResponse: true }));
	},

	async revokeSession(input: { token: string; headers: Headers }): Promise<void> {
		await mutateAuth(
			async () =>
				await withAuthFailures(async () => await auth.api.revokeSession({ body: { token: input.token }, headers: input.headers })),
		);
	},

	async changePassword(input: { currentPassword: string; newPassword: string; headers: Headers }): Promise<Response> {
		return await mutateAuth(
			async () =>
				await auth.api.changePassword({
					// `revokeOtherSessions` is forced on by the before-hook in better-auth.config.
					body: { currentPassword: input.currentPassword, newPassword: input.newPassword, revokeOtherSessions: true },
					headers: input.headers,
					asResponse: true,
				}),
		);
	},

	async createUser(input: CreateUserInput): Promise<{ user: { id: string } }> {
		return await withAuthFailures(
			async () =>
				await auth.api.createUser({
					body: { name: input.name, email: input.email, password: input.password, role: input.role },
					headers: input.headers,
				}),
		);
	},

	async setUserPassword(input: { userId: string; newPassword: string; headers: Headers }): Promise<void> {
		await mutateAuth(
			async () =>
				await withAuthFailures(
					async () =>
						await auth.api.setUserPassword({ body: { userId: input.userId, newPassword: input.newPassword }, headers: input.headers }),
				),
		);
	},

	async setRole(input: { userId: string; role: "admin" | "user"; headers: Headers }): Promise<void> {
		await mutateAuth(
			async () =>
				await withAuthFailures(
					async () => await auth.api.setRole({ body: { userId: input.userId, role: input.role }, headers: input.headers }),
				),
		);
	},

	async banUser(input: { userId: string; banReason?: string | undefined; headers: Headers }): Promise<void> {
		await mutateAuth(
			async () =>
				await withAuthFailures(
					async () => await auth.api.banUser({ body: { userId: input.userId, banReason: input.banReason }, headers: input.headers }),
				),
		);
	},

	async unbanUser(input: { userId: string; headers: Headers }): Promise<void> {
		await mutateAuth(
			async () => await withAuthFailures(async () => await auth.api.unbanUser({ body: { userId: input.userId }, headers: input.headers })),
		);
	},

	async removeUser(input: { userId: string; headers: Headers }): Promise<void> {
		await mutateAuth(
			async () => await withAuthFailures(async () => await auth.api.removeUser({ body: { userId: input.userId }, headers: input.headers })),
		);
	},

	/**
	 * Removes a user without a caller session. `removeUser` requires one, so a
	 * caller the host authorized itself (an administrator's API key) would be
	 * refused there; this runs the same internal cleanup (sessions, accounts,
	 * hooks, cached sessions) the session-backed route ends in.
	 */
	async removeUserRecord(userId: string): Promise<void> {
		const context = await auth.$context;
		await mutateAuth(async () => await withAuthFailures(async () => await context.internalAdapter.deleteUser(userId)));
	},

	async enableTwoFactor(input: { password: string; headers: Headers }): Promise<Response> {
		return await mutateAuth(
			async () => await auth.api.enableTwoFactor({ body: { password: input.password }, headers: input.headers, asResponse: true }),
		);
	},

	async disableTwoFactor(input: { password: string; headers: Headers }): Promise<Response> {
		return await mutateAuth(
			async () => await auth.api.disableTwoFactor({ body: { password: input.password }, headers: input.headers, asResponse: true }),
		);
	},

	/**
	 * The account a pending two-factor challenge belongs to: the signed-in account while enrolling,
	 * else the account the signed `two_factor` challenge cookie names, read back from the verification
	 * record better-auth issued it for. `null` when neither identifies an account (better-auth then
	 * refuses the verification itself).
	 */
	async resolvePendingTwoFactorUserId(headers: Headers): Promise<string | null> {
		const userId = (await readSessionIdentity(headers))?.userId;
		if (userId) return userId;

		const ctx = await auth.$context;
		const signedValue = readCookieValue(headers, ctx.createAuthCookie("two_factor").name);
		if (!signedValue) return null;

		const separator = signedValue.lastIndexOf(".");
		if (separator < 1) return null;
		const identifier = signedValue.slice(0, separator);
		const signature = signedValue.slice(separator + 1);
		if (!constantTimeEquals(signature, await makeSignature(identifier, ctx.secret))) return null;

		const challenge = await ctx.internalAdapter.findVerificationValue(identifier);
		if (!(challenge && new Date(challenge.expiresAt).getTime() > Date.now())) return null;

		return challenge.value;
	},

	async verifyTotp(input: { code: string; headers: Headers }): Promise<Response> {
		return await auth.api.verifyTOTP({ body: { code: input.code }, headers: input.headers, asResponse: true });
	},

	async verifyBackupCode(input: { code: string; headers: Headers }): Promise<Response> {
		return await auth.api.verifyBackupCode({ body: { code: input.code }, headers: input.headers, asResponse: true });
	},

	async generateBackupCodes(input: { password: string; headers: Headers }): Promise<Response> {
		return await auth.api.generateBackupCodes({ body: { password: input.password }, headers: input.headers, asResponse: true });
	},
};

/**
 * The account behind the request's session cookie, through the 5 s session cache the auth
 * derive already primed. The cache key is better-auth's own session cookie value, read with
 * the cookie reader below; without that cookie there is nothing to key on, so the read goes
 * straight through (better-auth answers it without touching the database). A cached session
 * whose expiry has since passed counts as no session, exactly as a fresh better-auth read
 * refuses it — the cache must not extend an expired session.
 */
async function readSessionIdentity(headers: Headers): Promise<{ userId: string; sessionId: string } | null> {
	const readSession = () => betterAuthApi.getSession({ headers, query: { disableCookieCache: true, disableRefresh: true } });
	const ctx = await auth.$context;
	const token = readCookieValue(headers, ctx.authCookies.sessionToken.name);
	let session: Awaited<ReturnType<typeof betterAuthApi.getSession>>;
	if (token) session = await getOrSetSession(token, readSession);
	else session = await readSession();
	if (!session) return null;

	const expiresAt = new Date(session.session.expiresAt).getTime();
	if (Number.isFinite(expiresAt) && expiresAt < Date.now()) return null;

	return { userId: session.user.id, sessionId: session.session.id };
}

/** The first value sent for one cookie name, URL-decoded the way better-auth reads cookies. */
function readCookieValue(headers: Headers, name: string): string | null {
	const cookie = headers.get("cookie");
	if (!cookie) return null;

	// One scan over the `;` segments: the name and value edges are trimmed in
	// place, and only the matching segment is sliced.
	let segmentStart = 0;
	while (segmentStart < cookie.length) {
		let segmentEnd = cookie.indexOf(";", segmentStart);
		if (segmentEnd === -1) segmentEnd = cookie.length;

		const separator = cookie.indexOf("=", segmentStart);
		if (separator > 0 && separator < segmentEnd && cookie.slice(segmentStart, separator).trim() === name) {
			const raw = cookie.slice(separator + 1, segmentEnd).trim();
			const unquoted = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? raw.slice(1, -1) : raw;
			try {
				return decodeURIComponent(unquoted);
			} catch {
				return unquoted;
			}
		}

		segmentStart = segmentEnd + 1;
	}

	return null;
}
