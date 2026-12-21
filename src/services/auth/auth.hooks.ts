import { AdminCreateUserSchema, RegisterRequestSchema } from "@reelvault/sdk/common";
import type { PluginLoginMethod, UserCreationCandidate, UserDeletionCandidate, UserRegistrationCandidate } from "@reelvault/sdk/plugin";
import { Value } from "@sinclair/typebox/value";

import { serverConfig } from "@/config/server/server.config";
import { registerTypeboxFormats } from "@/config/typebox-formats.config";
import type { AuthSessionCreation } from "@/integrations/better-auth/better-auth.ports";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { recordSecurityEvent } from "@/services/admin/audit/security-audit.utils";
import { evictExcessSessions } from "@/services/auth/sessions/session-revocation.service";
import { assertTwoFactorLoginAllowed, twoFactorEnforcementEnabled } from "@/services/auth/two-factor/two-factor.policy";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { assertHookChangesAllowed, hookCandidateInvalid, PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";
import { normalizeAccountRole } from "@/utils/auth/role.utils";
import { getStampedClientIp } from "@/utils/http/client-ip.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNonEmptyString } from "@/utils/types/type.utils";

const logger = createLogger("AuthHooks");

registerTypeboxFormats();

/** Request headers a registration hook never sees: they carry the caller's credentials. */
const WITHHELD_REGISTRATION_HEADERS = new Set(["cookie", "authorization"]);

/** Endpoints that finish a password login: the credentials were verified before the session exists. */
const PASSWORD_LOGIN_PATHS = new Set(["/sign-in/email", "/two-factor/verify-totp", "/two-factor/verify-backup-code"]);

const ACCOUNT_ROLES = ["admin", "user"] as const;

function registrationHeaders(headers: Headers): Record<string, string> {
	const visible: Record<string, string> = {};
	for (const [name, value] of headers) {
		if (!WITHHELD_REGISTRATION_HEADERS.has(name)) visible[name] = value;
	}

	return visible;
}

/**
 * Runs `beforeUserRegister` for a self-registration. Only the email and the
 * name may change; both pass the registration schema before they are used.
 */
export async function runBeforeUserRegister(input: {
	email: string;
	name: string;
	request: Request;
}): Promise<{ email: string; name: string }> {
	const hook = PLUGIN_HOOK_NAMES.userRegister;
	let email = input.email;
	let name = input.name;
	if (pluginHookBus.hasHandlers(hook)) {
		const original: UserRegistrationCandidate = {
			email: input.email,
			name: input.name,
			ip: getStampedClientIp(input.request.headers),
			headers: registrationHeaders(input.request.headers),
		};
		const candidate = await pluginHookBus.run(hook, original);
		assertHookChangesAllowed(hook, original, candidate, ["email", "name"]);
		email = candidate.email;
		name = candidate.name;
	}
	// Validation is not handler-only: a caller without the route schema must still be refused.
	if (!Value.Check(RegisterRequestSchema.properties.email, email)) throw hookCandidateInvalid(hook, "email");
	if (!Value.Check(RegisterRequestSchema.properties.username, name)) throw hookCandidateInvalid(hook, "name");

	return { email, name };
}

/**
 * Runs `beforeUserCreate` for an administrator creating an account. The email
 * stays as sent; the name and role must match what the admin form accepts.
 */
export async function runBeforeUserCreate(input: UserCreationCandidate): Promise<{ name: string; role: "admin" | "user" }> {
	const original: UserCreationCandidate = { email: input.email, name: input.name, role: input.role };
	const hook = PLUGIN_HOOK_NAMES.userCreate;
	const candidate = await pluginHookBus.run(hook, original);
	assertHookChangesAllowed(hook, original, candidate, ["name", "role"]);
	if (!Value.Check(AdminCreateUserSchema.properties.name, candidate.name)) throw hookCandidateInvalid(hook, "name");
	if (!ACCOUNT_ROLES.includes(candidate.role)) throw hookCandidateInvalid(hook, "role");

	return { name: candidate.name, role: candidate.role };
}

/**
 * Runs `beforeUserLogin` for a login whose credentials are verified. The hook
 * is read-only: its return value is ignored, and only a rejection changes the outcome.
 */
export async function runBeforeUserLogin(input: {
	userId: string;
	email: string;
	ip: string | null;
	method: PluginLoginMethod;
}): Promise<void> {
	if (!pluginHookBus.hasHandlers(PLUGIN_HOOK_NAMES.userLogin)) return;

	await pluginHookBus.run(PLUGIN_HOOK_NAMES.userLogin, input);
}

/**
 * Runs `beforeUserDelete` before an account and its profiles are removed. The
 * hook is read-only: its return value is ignored, and only a rejection changes
 * the outcome (the bus answers a `rejectPluginHook` as `plugin.hook_rejected`).
 */
export async function runBeforeUserDelete(input: UserDeletionCandidate): Promise<void> {
	if (!pluginHookBus.hasHandlers(PLUGIN_HOOK_NAMES.userDelete)) return;

	await pluginHookBus.run(PLUGIN_HOOK_NAMES.userDelete, input);
}

/** The login method a Better Auth session endpoint completes, or undefined when the session is not a login. */
export function sessionLoginMethod(path: string | undefined): "password" | undefined {
	if (path === undefined || !PASSWORD_LOGIN_PATHS.has(path)) return undefined;

	return "password";
}

/** Better Auth's session-creating hook: refuses the login before the session row is written. */
export async function beforeSessionLogin(session: AuthSessionCreation): Promise<void> {
	const method = sessionLoginMethod(session.path);
	const needsPolicy = twoFactorEnforcementEnabled();
	const needsLoginHook = method !== undefined && pluginHookBus.hasHandlers(PLUGIN_HOOK_NAMES.userLogin);
	if (!(needsPolicy || needsLoginHook)) return;

	const user = await usersRepository.findById(session.userId);
	if (!user) return;
	// Every Better Auth session path (sign-in, sign-up, 2FA verification, password
	// change) goes through this hook; enforce the 2FA policy before the row exists.
	if (needsPolicy) assertTwoFactorLoginAllowed({ ...user, role: normalizeAccountRole(user.role) });
	if (method === undefined || !needsLoginHook) return;
	// A password sign-in that still requires a second factor creates a temporary
	// session here; the two-factor plugin discards it. The completed login runs
	// the hook once more when the challenge is verified.
	if (session.path === "/sign-in/email" && user.twoFactorEnabled) return;

	await runBeforeUserLogin({ userId: user.id, email: user.email, ip: getStampedClientIp(session.headers), method });
}

/** Better Auth's session-created hook: backfills missing client metadata and enforces the per-account session cap. */
export async function afterSessionLogin(session: AuthSessionCreation): Promise<void> {
	if (!session.sessionId) return;
	if (session.headers) {
		const missingIp = !isNonEmptyString(session.ipAddress);
		const missingUserAgent = !isNonEmptyString(session.userAgent);
		if (missingIp || missingUserAgent) {
			const ipAddress = missingIp ? getStampedClientIp(session.headers) : null;
			const userAgent = missingUserAgent ? session.headers.get("user-agent") : null;
			await sessionsRepository.updateClientMetadata({
				sessionId: session.sessionId,
				userId: session.userId,
				...(isNonEmptyString(ipAddress) ? { ipAddress } : {}),
				...(isNonEmptyString(userAgent) ? { userAgent } : {}),
			});
		}
	}
	// A password sign-in that still needs a second factor creates a temporary
	// session; the challenge verification enforces the cap once it survives.
	if (session.path === "/sign-in/email") {
		const user = await usersRepository.findById(session.userId);
		if (user?.twoFactorEnabled === true) return;
	}
	await evictExcessSessions({ userId: session.userId, currentSessionId: session.sessionId }, serverConfig.auth.maxSessionsPerAccount);
}

/**
 * Announces a login whose session survived the endpoint: the audit entry and the
 * `user.logged-in` event. A password sign-in that still waits for a second factor
 * never reaches this (its temporary session is discarded), so a challenge that is
 * never completed announces nothing and a completed one announces once.
 */
export function onLoginCompleted(login: { userId: string; path: string | undefined; headers: Headers | undefined }): void {
	const method = sessionLoginMethod(login.path);
	if (method === undefined) return;

	recordSecurityEvent(logger, {
		action: "create",
		resourceType: "auth.login",
		resourceId: login.userId,
		after: { outcome: "success", method },
		context: { actorUserId: login.userId, headers: login.headers },
	});
	pluginEventBus.publish("user.logged-in", { userId: login.userId, method });
}
