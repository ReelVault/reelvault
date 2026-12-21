import { randomBytes } from "node:crypto";
import { join } from "node:path";

import type { SetupState } from "@reelvault/sdk/common";

import { env, generatedSecrets } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { HOUR } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { toAuthFailure } from "@/integrations/better-auth/better-auth.failures";
import { type RegistrationInviteReservation, registrationInvitesRepository } from "@/repositories/auth/registration-invites.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { assertPasswordPolicy } from "@/services/auth/password/password-policy";
import { assertTwoFactorLoginAllowed } from "@/services/auth/two-factor/two-factor.policy";
import { currentLanAccess, type LanAccessStatus, type LanEndpoint } from "@/system/discovery.service";
import { constantTimeEquals, createHash } from "@/utils/crypto/crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { getStampedClientIp, isLoopbackClientAddress, isLoopbackOnlyForwardedChain } from "@/utils/http/client-ip.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

/** First-run state before the caller-specific `next` step is added. */
type SetupStatus = Omit<SetupState, "next"> & { lanEndpoints?: LanEndpoint[] };

interface SetupAccessInput {
	token: string | null;
	/** The client address the middleware resolved; without a setup token only a loopback one may act. */
	clientAddress: string | null;
	/** TCP peer of the connection; a forwarded address never stands in for a direct loopback peer. */
	peerAddress?: string | null | undefined;
	/** Raw `X-Forwarded-For` header, checked so a same-host proxy cannot pass a remote client off as loopback. */
	forwardedFor?: string | null | undefined;
}

interface CreateAdminInput extends SetupAccessInput {
	name: string;
	email: string;
	password: string;
	headers?: Headers | undefined;
}

interface CreateUserInput {
	name: string;
	email: string;
	password: string;
	/** Invite proof for `invite` mode; supplied by the authenticated route, never by a query string. */
	inviteToken?: string | undefined;
	headers?: Headers | undefined;
}

const LEADING_AT_PATTERN = /^@/;
const MAX_REGISTRATION_INVITES = 256;

export interface IssuedRegistrationInvite {
	id: string;
	/** The raw token handed to the administrator; only its hash is stored. */
	token: string;
	/** Epoch milliseconds at which the invite stops being usable. */
	expiresAt: number;
}

/** Which registration policy applies. The legacy flag only opens the default `off` mode. */
export function effectiveRegistrationMode(): "off" | "open" | "invite" | "domain_allowlist" {
	const mode = serverConfig.auth.registrationMode;
	if (mode !== "off") return mode;

	return systemSettingsStore.get("auth.allowRegistration") ? "open" : "off";
}

function hashInviteToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/**
 * Whether a first-run setup request provably came from this machine: the TCP
 * peer is loopback, the resolved client address is loopback too, and no
 * forwarded hop names a non-loopback client. A same-host proxy makes the peer
 * loopback, so the forwarded chain is what refuses a remote client there
 * without a setup token.
 */
function isDirectLoopbackSetup(input: SetupAccessInput): boolean {
	return (
		isLoopbackClientAddress(input.peerAddress) &&
		isLoopbackClientAddress(input.clientAddress) &&
		isLoopbackOnlyForwardedChain(input.forwardedFor)
	);
}

/** Host-issued invite proof; the admin route authenticates the caller before issuing one. */
export async function issueRegistrationInvite(now: number = Date.now(), createdByUserId?: string): Promise<IssuedRegistrationInvite> {
	const nowDate = new Date(now);
	await registrationInvitesRepository.deleteExpired(nowDate, MAX_REGISTRATION_INVITES);
	if ((await registrationInvitesRepository.countActive(nowDate)) >= MAX_REGISTRATION_INVITES) {
		throw new DomainError("too_many_requests", "Registration invite registry is full", {
			code: "auth.registration_invite_limit",
		});
	}

	const token = randomBytes(24).toString("base64url");
	const expiresAt = now + serverConfig.auth.registrationInviteTtlHours * HOUR;
	const inserted = await registrationInvitesRepository.create({
		tokenHash: hashInviteToken(token),
		expiresAt: new Date(expiresAt),
		createdByUserId,
	});

	return { id: inserted.id, token, expiresAt };
}

/** The invites that can still be used, as one page (the registry is capped, so it is never truncated). */
export async function listActiveRegistrationInvites() {
	const rows = await registrationInvitesRepository.findActive(new Date());
	const data = rows.map((row) => ({
		id: row.id,
		createdByUserId: row.createdByUserId,
		createdAt: row.createdAt.toISOString(),
		expiresAt: row.expiresAt.toISOString(),
	}));

	return { page: 1, limit: MAX_REGISTRATION_INVITES, total: data.length, totalPages: data.length > 0 ? 1 : 0, hasMore: false, data };
}

/** Withdraws an unused invite so its token stops working; `false` means it was unknown or already used. */
export async function revokeRegistrationInvite(id: string): Promise<boolean> {
	return await registrationInvitesRepository.deleteUnconsumed(id);
}

function assertAllowedEmailDomain(email: string): void {
	const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
	const allowed = serverConfig.auth.registrationAllowedDomains
		.split(",")
		.map((entry) => entry.trim().toLowerCase().replace(LEADING_AT_PATTERN, ""))
		.filter((entry) => entry.length > 0);

	// An empty allowlist permits nobody: fail closed instead of opening registration.
	if (!allowed.includes(domain)) {
		throw new DomainError("forbidden", "Registration is limited to allowed email domains", {
			code: "auth.registration_domain_not_allowed",
		});
	}
}

class FirstRunSetupService {
	readonly serviceName = "FirstRunSetupService";
	readonly logger = createLogger("FirstRunSetupService");

	private operation: Promise<void> = Promise.resolve();
	private firstRunHintLogged = false;

	private get tokenRequired(): boolean {
		return env.SETUP_TOKEN_ENABLED === "true";
	}

	/**
	 * While setup is required and no public URL is set, the status also lists the LAN addresses the first-run screen shows. A public
	 * URL is the address to use instead, so the LAN list is left out.
	 */
	async getStatus(lanAccess: () => LanAccessStatus = currentLanAccess): Promise<SetupStatus> {
		const required = await this.isRequired();
		if (required) this.logFirstRunHint();

		const status: SetupStatus = { required, tokenRequired: this.tokenRequired };
		if (!required || env.APP_PUBLIC_URL) return status;

		return { ...status, ...lanAccess() };
	}

	async isRequired(): Promise<boolean> {
		// A yes/no answer, not a total: the count scanned the whole users table
		// for every status poll.
		return !(await usersRepository.hasAny());
	}

	async registerUser(input: CreateUserInput): Promise<Response> {
		assertPasswordPolicy(input.password);
		return await this.withExclusiveOperation(async () => {
			if (await this.isRequired()) {
				this.logFirstRunHint();
				throw new DomainError("forbidden", "Complete first-run setup before registering users", { code: "auth.setup_incomplete" });
			}

			const mode = effectiveRegistrationMode();
			if (mode === "off") {
				throw new DomainError("forbidden", "User registration is disabled on this server", { code: "auth.registration_disabled" });
			}

			const now = Date.now();
			let reservedInvite: RegistrationInviteReservation | undefined;
			if (mode === "invite" && input.inviteToken) {
				reservedInvite = await registrationInvitesRepository.consume(hashInviteToken(input.inviteToken), new Date(now));
			}
			if (mode === "invite" && reservedInvite === undefined) {
				throw new DomainError("forbidden", "Registration requires a valid invite", { code: "auth.registration_invite_invalid" });
			}
			if (mode === "domain_allowlist") assertAllowedEmailDomain(input.email);

			// Refuse before Better Auth creates the user: a session hook refusal
			// would otherwise leave an account row behind.
			assertTwoFactorLoginAllowed({ role: "user", twoFactorEnabled: false, createdAt: new Date() });

			const { name, email, password } = input;
			let response: Response;
			try {
				response = await betterAuthApi.signUpEmail({ name, email, password, headers: input.headers });
			} catch (error) {
				// A failed sign-up must not burn a shared invite.
				await this.releaseInvite(reservedInvite?.id);
				throw error;
			}

			if (!response.ok) {
				await this.releaseInvite(reservedInvite?.id);
				return response;
			}

			if (reservedInvite) await this.markInviteConsumedBy(reservedInvite.id, email);

			return response;
		});
	}

	/** Same credential/loopback rule for every setup-time mutation: setup token when enabled, else a direct loopback peer. */
	private assertSetupAccess(input: SetupAccessInput): void {
		const configuredToken = env.SETUP_TOKEN ?? "";
		if (this.tokenRequired && (configuredToken.length === 0 || !constantTimeEquals(input.token ?? "", configuredToken))) {
			throw new DomainError("forbidden", "Invalid first-run setup token", { code: "auth.setup_token_invalid" });
		}
		if (!(this.tokenRequired || isDirectLoopbackSetup(input))) {
			throw new DomainError("forbidden", "First-run setup without a setup token is only accepted from a loopback address", {
				code: "setup.remote_not_allowed",
			});
		}
	}

	/** Allows a restore only while setup is still required and the caller passed the setup credential/loopback rule. */
	async assertRestoreAllowedFromRequest(headers: Headers, peerAddress?: string | null): Promise<void> {
		this.assertSetupAccess({
			token: headers.get("x-setup-token"),
			clientAddress: getStampedClientIp(headers),
			peerAddress,
			forwardedFor: headers.get("x-forwarded-for"),
		});
		if (!(await this.isRequired())) {
			throw new DomainError("conflict", "First-run setup has already been completed", { code: "auth.setup_completed" });
		}
	}

	async createAdmin(input: CreateAdminInput): Promise<Response> {
		// Opt-in hardening for exposed instances (SETUP_TOKEN_ENABLED=true). A
		// default home install completes setup straight from the wizard on this machine.
		this.assertSetupAccess(input);

		assertPasswordPolicy(input.password);

		return await this.withExclusiveOperation(async () => {
			if (!(await this.isRequired()))
				throw new DomainError("conflict", "First-run setup has already been completed", { code: "auth.setup_completed" });

			assertTwoFactorLoginAllowed({ role: "admin", twoFactorEnabled: false, createdAt: new Date() });

			let response: Response;
			try {
				response = await betterAuthApi.signUpEmail({
					name: input.name,
					email: input.email,
					password: input.password,
					headers: input.headers,
				});
			} catch (error) {
				// Better Auth wrote the account before a failing user-created hook threw: undo it, or setup counts as done.
				await this.discardIncompleteAdministrator(input.email);
				throw error;
			}

			if (!response.ok) {
				// A failing user-created hook surfaces as a 422 after the account row was written; undo it too.
				await this.discardIncompleteAdministrator(input.email);
				throw await toAuthFailure(response);
			}

			const user = await usersRepository.findByEmail(input.email);
			if (!user)
				throw new DomainError("internal", "First-run administrator was created without a user record", { code: "auth.setup_user_missing" });

			try {
				await usersRepository.promoteToAdmin(user.id);
			} catch (error) {
				// The account exists but has no administrator role; leaving it would close setup with no admin at all.
				await this.discardIncompleteAdministrator(input.email);
				throw error;
			}

			return response;
		});
	}

	async createAdminFromRequest(
		body: { name: string; email: string; password: string },
		headers: Headers,
		peerAddress?: string | null,
	): Promise<Response> {
		return await runSafely(this, "createAdmin", () =>
			this.createAdmin({
				token: headers.get("x-setup-token"),
				clientAddress: getStampedClientIp(headers),
				peerAddress,
				forwardedFor: headers.get("x-forwarded-for"),
				name: body.name,
				email: body.email,
				password: body.password,
				headers,
			}),
		);
	}

	/** Returns a reservation from a failed sign-up; a storage failure is logged, never allowed to mask the sign-up error. */
	private async releaseInvite(inviteId: string | undefined): Promise<void> {
		if (!inviteId) return;

		try {
			await registrationInvitesRepository.release(inviteId);
		} catch (error) {
			this.logger.warn("Failed to release a registration invite reservation", { error, inviteId });
		}
	}

	/**
	 * Undoes the account a failed first-run setup created. Setup is only reachable while no account exists, so the
	 * account behind this e-mail is the one this attempt just made; removing it keeps setup required and retryable.
	 * A cleanup failure is logged, never allowed to mask the original setup error.
	 */
	private async discardIncompleteAdministrator(email: string): Promise<void> {
		try {
			const user = await usersRepository.findByEmail(email);
			if (user) await usersRepository.deleteById(user.id);
		} catch (error) {
			this.logger.warn("Failed to remove the account of an incomplete first-run setup", { error });
		}
	}

	/** Audit-only update after a successful sign-up; the account exists either way, so a failure is logged. */
	private async markInviteConsumedBy(inviteId: string, email: string): Promise<void> {
		try {
			const user = await usersRepository.findByEmail(email);
			if (!user) return;

			await registrationInvitesRepository.markConsumedBy(inviteId, user.id);
		} catch (error) {
			this.logger.warn("Failed to record the registration invite consumer", { error, inviteId });
		}
	}

	private async withExclusiveOperation<T>(operation: () => Promise<T>): Promise<T> {
		const previous = this.operation;
		let release!: () => void;
		this.operation = new Promise<void>((resolve) => {
			release = resolve;
		});

		await previous;
		try {
			return await operation();
		} finally {
			release();
		}
	}

	private logFirstRunHint(): void {
		if (this.firstRunHintLogged) return;

		this.firstRunHintLogged = true;

		if (!this.tokenRequired) {
			this.logger.warn(
				"First-run setup required. Open ReelVault in your browser and create the administrator account in the setup wizard.",
			);

			return;
		}

		if (generatedSecrets.SETUP_TOKEN && env.SETUP_TOKEN) {
			// The log is persisted and readable by administrators, so the secret itself stays out of it.
			this.logger.warn(`First-run setup required. Read the one-time setup token (SETUP_TOKEN) from ${join(env.ROOT_DIR, "secrets.env")}.`);

			return;
		}

		this.logger.warn("First-run setup required. Use the configured SETUP_TOKEN.");
	}
}

export const firstRunSetupService = new FirstRunSetupService();
