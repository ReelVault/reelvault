import type {
	AuthProfile,
	AuthSession,
	AuthUser,
	ChangePasswordRequest,
	LoginRequest,
	RegisterRequest,
	Session,
	SessionResponse,
	User,
} from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { toAuthFailure } from "@/integrations/better-auth/better-auth.failures";
import { wireAuthSession, wireAuthUserCreated } from "@/integrations/better-auth/better-auth.ports";
import { credentialsRepository } from "@/repositories/auth/credentials.repository";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { type ProfileRow, profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { recordSecurityEvent } from "@/services/admin/audit/security-audit.utils";
import { afterSessionLogin, beforeSessionLogin, onLoginCompleted, runBeforeUserRegister } from "@/services/auth/auth.hooks";
import { firstRunSetupService } from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";
import { consumePasswordConfirmation } from "@/services/auth/password/password-confirm.limiter";
import { assertPasswordPolicy } from "@/services/auth/password/password-policy";
import { endSessionsAfterPasswordChange, endSignedOutSession } from "@/services/auth/sessions/session-revocation.service";
import { assertTwoFactorLoginAllowed, twoFactorEnforcementEnabled } from "@/services/auth/two-factor/two-factor.policy";
import { runBeforeProfileCreate } from "@/services/users/profiles/profile.hooks";
import { type ResolvedProfilePolicy, resolvePolicyById, toEffectiveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { normalizeAccountRole } from "@/utils/auth/role.utils";
import { InMemoryRateLimiter } from "@/utils/cache/in-memory.limiter";
import { hashAccountPassword, passwordHashNeedsRehash } from "@/utils/crypto/password-hash.utils";
import { assertFound, assertPresent, assertUserId, DomainError } from "@/utils/errors/domain.errors";
import { getStampedClientIp, toRateLimitKey } from "@/utils/http/client-ip.utils";
import { rewriteCookieDomain } from "@/utils/http/cookie-domain.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { serializeDate } from "@/utils/time/time.utils";
import { normalizeLower } from "@/utils/types/type.utils";

const LOGIN_ACCOUNT_WINDOW_MS = 5 * 60_000;
/** Attempts from every address against one account in the window. Far above the per-address threshold, so one address
 * cannot lock the owner out of an account, yet distributed guessing still runs into a bound. Past it an attempt waits
 * instead of being refused, so the owner's correct password always works. */
const LOGIN_ACCOUNT_CEILING_ATTEMPTS = 50;
/** The account budget is still finite: at this many attempts in the window every address is refused. */
const LOGIN_ACCOUNT_HARD_LIMIT_ATTEMPTS = 300;
/** Each attempt past the ceiling waits this much longer, up to the cap: distributed guessing drops to seconds per guess. */
const LOGIN_OVERAGE_DELAY_STEP_MS = 2_000;
const LOGIN_OVERAGE_DELAY_MAX_MS = 5_000;
const UNKNOWN_CLIENT_ADDRESS = "unknown";
const LOGIN_ADDRESS_OVERFLOW_SCOPE = "login-address";
const LOGIN_ACCOUNT_OVERFLOW_SCOPE = "login-account";
/** Per (account, client address) throttle: the route-level limiter is per-IP, which distributed attempts against one account can
 * sidestep. The threshold is REELVAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS (see env.ts); the ceiling is counted per account. */
const loginAttemptLimiter = new InMemoryRateLimiter();
const logger = createLogger("AuthService");

/** Structured failure description for the security audit; passwords are never part of it. */
function describeLoginFailure(error: unknown): { resourceType: string; after: Record<string, unknown> } {
	const code = error instanceof DomainError ? error.code : "auth.login_failed";
	if (code !== "rate_limit.exceeded") return { resourceType: "auth.login", after: { outcome: "failure", code } };

	const after: Record<string, unknown> = { outcome: "locked", code };
	if (error instanceof DomainError && typeof error.params?.retryAfterSeconds === "number") {
		after.retryAfterSeconds = error.params.retryAfterSeconds;
	}

	return { resourceType: "auth.login_lockout", after };
}

/**
 * Hands Better Auth its application reactions. Every user Better Auth creates
 * (sign-up, admin create, first-run setup) gets its first profile. Called once at boot.
 */
export function registerAuthListeners(): void {
	wireAuthUserCreated({
		onUserCreated: async (user) => {
			const name = await runBeforeProfileCreate({ userId: user.id, name: user.name });
			const profile = await profilesRepository.createAndRead(user.id, { name });
			if (!profile) throw new DomainError("internal", "Profile was not stored", { code: "profile.save_failed" });
			// Every profile owns its system default list from the moment it exists.
			await playlistsRepository.ensureDefaultForProfile(profile.id);
		},
	});
	wireAuthSession({
		onSessionCreating: beforeSessionLogin,
		onSessionCreated: afterSessionLogin,
		onLoginCompleted,
	});
}

/** Throws the shared rate-limit failure for a spent login budget. */
function throwLoginLimited(resetMs: number): never {
	throw new DomainError("too_many_requests", "Too many login attempts for this account.", {
		code: "rate_limit.exceeded",
		params: { retryAfterSeconds: Math.ceil(resetMs / 1000) },
	});
}

/**
 * How long an attempt waits before the password is checked: none under the account ceiling, then
 * a growing pause per attempt past it, capped. The delay bounds distributed guessing as well as a
 * refusal did while never locking the owner out; only the hard limit refuses.
 */
function loginDelayMs(accountAttempts: number): number {
	const overage = accountAttempts - LOGIN_ACCOUNT_CEILING_ATTEMPTS;
	if (overage <= 0) return 0;

	return Math.min(overage * LOGIN_OVERAGE_DELAY_STEP_MS, LOGIN_OVERAGE_DELAY_MAX_MS);
}

/** Reserves one sign-in attempt against the address and account budgets; returns how long to wait before verifying. */
function consumeLoginAttempt(addressKey: string, accountCeilingKey: string): number {
	const maxAddressAttempts = serverConfig.auth.loginAccountMaxAttempts;
	const now = Date.now();
	const addressStatus = loginAttemptLimiter.peek(
		addressKey,
		maxAddressAttempts,
		now,
		LOGIN_ACCOUNT_WINDOW_MS,
		LOGIN_ADDRESS_OVERFLOW_SCOPE,
	);
	if (addressStatus?.remaining === 0) throwLoginLimited(addressStatus.resetMs);

	const ceilingStatus = loginAttemptLimiter.peek(
		accountCeilingKey,
		LOGIN_ACCOUNT_HARD_LIMIT_ATTEMPTS,
		now,
		LOGIN_ACCOUNT_WINDOW_MS,
		LOGIN_ACCOUNT_OVERFLOW_SCOPE,
	);
	if (ceilingStatus?.remaining === 0) throwLoginLimited(ceilingStatus.resetMs);

	// Reserve the attempt before the async password check so parallel guesses
	// cannot slip past the limit; a success clears both budgets below.
	const addressResult = loginAttemptLimiter.consume(
		addressKey,
		maxAddressAttempts,
		LOGIN_ACCOUNT_WINDOW_MS,
		now,
		LOGIN_ADDRESS_OVERFLOW_SCOPE,
	);
	if (!addressResult.allowed) throwLoginLimited(addressResult.resetMs);
	const ceilingResult = loginAttemptLimiter.consume(
		accountCeilingKey,
		LOGIN_ACCOUNT_HARD_LIMIT_ATTEMPTS,
		LOGIN_ACCOUNT_WINDOW_MS,
		now,
		LOGIN_ACCOUNT_OVERFLOW_SCOPE,
	);
	if (!ceilingResult.allowed) throwLoginLimited(ceilingResult.resetMs);

	return loginDelayMs(LOGIN_ACCOUNT_HARD_LIMIT_ATTEMPTS - ceilingResult.remaining);
}

/** Rehashes a legacy or older-parameter password hash after the password was verified during sign-in. */
async function rehashPasswordAfterLogin(email: string, password: string): Promise<void> {
	const user = await usersRepository.findByEmail(email);
	if (!user) return;

	const storedHash = await credentialsRepository.findPasswordHash(user.id);
	if (!(storedHash && passwordHashNeedsRehash(storedHash))) return;

	const upgraded = await hashAccountPassword(password);
	await credentialsRepository.setPasswordHash(user.id, upgraded);
}

export const authService = {
	serviceName: "AuthService",
	logger,

	async register(body: RegisterRequest, request: Request): Promise<Response> {
		return await runSafely(authService, "register", async () => {
			// Runs before the setup lock that registerUser takes, so a hook never holds it.
			const account = await runBeforeUserRegister({ email: body.email, name: body.username, request });
			const response = await firstRunSetupService.registerUser({
				email: account.email,
				password: body.password,
				name: account.name,
				inviteToken: request.headers.get("x-registration-invite") ?? undefined,
				headers: request.headers,
			});

			if (!response.ok) throw await toAuthFailure(response);

			const registered = await usersRepository.findByEmail(account.email);
			if (registered) pluginEventBus.publish("user.registered", { userId: registered.id });

			return rewriteCookieDomain(response, request.headers.get("origin"), request.headers.get("host"));
		});
	},

	async changePassword(body: ChangePasswordRequest, request: Request, userId?: string, currentSessionId?: string): Promise<Response> {
		return await runSafely(authService, "changePassword", async () => {
			assertUserId(userId);
			assertPresent(currentSessionId, "Current session id is required to end the other sessions");
			// One account-wide budget with the other password-confirmation routes, before the password is checked.
			consumePasswordConfirmation(userId);
			assertPasswordPolicy(body.newPassword);
			// Better Auth hashes the new password before checking the current one; verify the
			// current password first so a wrong guess cannot trigger the expensive new hash.
			if (
				!(await betterAuthApi.verifyCurrentPassword({
					password: body.currentPassword,
					headers: request.headers,
				}))
			) {
				throw new DomainError("validation", "Current password is incorrect", { code: "auth.invalid_current_password" });
			}
			// awaits: sequential — the session ids are read before the password change ends those sessions.
			const endedSessionIds = await sessionsRepository.findIdsByUserId(userId);
			const response = await betterAuthApi.changePassword({
				currentPassword: body.currentPassword,
				newPassword: body.newPassword,
				headers: request.headers,
			});
			if (!response.ok) throw await toAuthFailure(response, "auth.invalid_current_password");
			// Better Auth has ended every session of the account and opened the caller's new one; the cleanup covers the rest.
			// A stolen integration key must not survive a password change either.
			const context = { actorUserId: userId, headers: request.headers };
			await Promise.all([
				endSessionsAfterPasswordChange({ userId, currentSessionId, endedSessionIds }, context),
				apiKeysService.revokeAllForUser(userId),
			]);
			pluginEventBus.publish("user.password-changed", { userId });

			return rewriteCookieDomain(response, request.headers.get("origin"), request.headers.get("host"));
		});
	},

	async login(body: LoginRequest, request: Request): Promise<Response> {
		return await runSafely(authService, "login", async () => {
			const account = normalizeLower(body.email.trim());
			const addressKey = `login:${account}:${toRateLimitKey(getStampedClientIp(request.headers) ?? UNKNOWN_CLIENT_ADDRESS)}`;
			const accountCeilingKey = `login-account:${account}`;

			try {
				// Instance-wide policy: an account without configured TOTP cannot sign
				// in while enforcement is on. Checked before credential verification so
				// the rejection never depends on the password being right.
				if (twoFactorEnforcementEnabled()) {
					const user = await usersRepository.findByEmail(body.email.trim());
					if (user) assertTwoFactorLoginAllowed({ ...user, role: normalizeAccountRole(user.role) });
				}

				const delayMs = consumeLoginAttempt(addressKey, accountCeilingKey);
				// Past the account ceiling the attempt is slowed, not refused: the owner's correct password still gets in.
				if (delayMs > 0) await Bun.sleep(delayMs);

				// The session hook (beforeUserLogin) reads the client address from these headers.
				const response = await betterAuthApi.signInEmail({
					email: body.email,
					password: body.password,
					headers: request.headers,
				});

				// better-auth answers with English prose; translate every failure (wrong credentials,
				// blocked account, ...) into a stable code the frontend can show.
				if (!response.ok) throw await toAuthFailure(response);

				// Typos before a correct password must not eat into the next sign-in's attempts,
				// from this address or against the account ceiling.
				loginAttemptLimiter.reset(addressKey);
				loginAttemptLimiter.reset(accountCeilingKey);
				await rehashPasswordAfterLogin(body.email.trim(), body.password);

				return rewriteCookieDomain(response, request.headers.get("origin"), request.headers.get("host"));
			} catch (error) {
				// Failed password logins, account blocks and throttle refusals belong in the
				// audit trail with the caller IP/User-Agent; never record the submitted password.
				const failure = describeLoginFailure(error);
				recordSecurityEvent(logger, {
					action: "create",
					resourceType: failure.resourceType,
					resourceId: account,
					after: failure.after,
					context: { headers: request.headers },
				});
				throw error;
			}
		});
	},

	async logout(request: Request): Promise<Response> {
		return await runSafely(authService, "logout", async () => {
			assertFound(request.headers, "Auth", "logout");

			// Resolved before the sign-out: afterwards the session (and its id) is gone.
			// awaits: sequential — the session identity is read before sign-out removes the session
			const identity = await betterAuthApi.getSessionIdentity(request.headers);
			const response = await betterAuthApi.signOut(request.headers);
			if (identity !== null && response.ok) {
				// The ended sign-in's push device, streams and sockets end with it, like every
				// other session revocation; the account's other sessions keep theirs.
				await endSignedOutSession(identity, { actorUserId: identity.userId, headers: request.headers });
				pluginEventBus.publish("user.logged-out", { userId: identity.userId });
			}

			return rewriteCookieDomain(response, request.headers.get("origin"), request.headers.get("host"));
		});
	},

	getMe(session?: Session | null, user?: User | null, profile?: ProfileRow | null): Promise<SessionResponse> {
		return runSafely(authService, "getMe", async () => {
			let publicProfile: AuthProfile | null = null;
			if (profile) publicProfile = toPublicProfile(profile, await resolvePolicyById(profile.policyId));

			return { session: session ? toPublicSession(session) : null, user: user ? toPublicUser(user) : null, profile: publicProfile };
		});
	},
};

function toPublicSession(session: Session): AuthSession {
	return {
		id: session.id,
		userId: session.userId,
		expiresAt: serializeDate(session.expiresAt),
		createdAt: serializeDate(session.createdAt),
		updatedAt: serializeDate(session.updatedAt),
	};
}

export function toPublicUser(user: User): AuthUser {
	return {
		id: user.id,
		name: user.name,
		email: user.email,
		emailVerified: user.emailVerified,
		image: user.image,
		role: user.role,
		twoFactorEnabled: user.twoFactorEnabled,
		createdAt: serializeDate(user.createdAt),
		updatedAt: serializeDate(user.updatedAt),
	};
}

/** The session copy of a profile carries its resolved policy, so clients never derive restrictions themselves. */
export function toPublicProfile(profile: ProfileRow, policy: ResolvedProfilePolicy): AuthProfile {
	return {
		id: profile.id,
		userId: profile.userId,
		name: profile.name,
		avatarUrl: profile.avatarUrl,
		policyId: profile.policyId,
		policy: toEffectiveProfilePolicy(policy),
		createdAt: serializeDate(profile.createdAt),
		updatedAt: serializeDate(profile.updatedAt),
	};
}
