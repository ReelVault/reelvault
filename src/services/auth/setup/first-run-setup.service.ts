import { randomBytes } from "node:crypto";
import type { SetupStatus } from "@reelvault/sdk/common";
import { env, generatedSecrets } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { HOUR } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { toAuthFailure } from "@/integrations/better-auth/better-auth.failures";
import { usersRepository } from "@/repositories/users.repository";
import { constantTimeEquals } from "@/utils/crypto.utils";
import { DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { runSafely } from "@/utils/safe-execute.utils";

interface CreateAdminInput {
	token: string | null;
	name: string;
	email: string;
	password: string;
}

interface CreateUserInput {
	name: string;
	email: string;
	password: string;
	/** Invite proof for `invite` mode; supplied by the authenticated route, never by a query string. */
	inviteToken?: string | undefined;
}

const LEADING_AT_PATTERN = /^@/;
const MAX_REGISTRATION_INVITES = 256;
/** Single-use invite tokens live only in this process; a restart invalidates them (no table in this phase). */
const inviteExpiryById = new Map<string, number>();

/** Which registration policy applies. The legacy flag only opens the default `off` mode. */
export function effectiveRegistrationMode(): "off" | "open" | "invite" | "domain_allowlist" {
	const mode = serverConfig.auth.registrationMode;
	if (mode !== "off") return mode;

	return systemSettingsStore.get("auth.allowRegistration") ? "open" : "off";
}

/** Host-issued invite proof. Not exposed on a route yet; callers must authenticate before issuing one. */
export function issueRegistrationInvite(now: number = Date.now()): string {
	pruneInvites(now);
	if (inviteExpiryById.size >= MAX_REGISTRATION_INVITES) {
		throw new DomainError("too_many_requests", "Registration invite registry is full", {
			code: "auth.registration_invite_limit",
		});
	}

	const token = randomBytes(24).toString("base64url");
	inviteExpiryById.set(token, now + serverConfig.auth.registrationInviteTtlHours * HOUR);

	return token;
}

function pruneInvites(now: number): void {
	for (const [token, expiresAt] of inviteExpiryById) {
		if (now > expiresAt) inviteExpiryById.delete(token);
	}
}

/** Reserves an unexpired invite; the caller restores it if the sign-up write fails. */
function takeInvite(token: string | undefined, now: number): number | undefined {
	if (!token) return undefined;

	pruneInvites(now);
	const expiresAt = inviteExpiryById.get(token);
	if (expiresAt === undefined) return undefined;

	inviteExpiryById.delete(token);

	return expiresAt;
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

	async getStatus(): Promise<SetupStatus> {
		const required = await this.isRequired();
		if (required) this.logFirstRunHint();

		return { required, tokenRequired: this.tokenRequired };
	}

	async isRequired(): Promise<boolean> {
		// A yes/no answer, not a total: the count scanned the whole users table
		// for every status poll.
		return !(await usersRepository.hasAny());
	}

	async registerUser(input: CreateUserInput): Promise<Response> {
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
			const reservedInvite = mode === "invite" ? takeInvite(input.inviteToken, now) : undefined;
			if (mode === "invite" && reservedInvite === undefined) {
				throw new DomainError("forbidden", "Registration requires a valid invite", { code: "auth.registration_invite_invalid" });
			}
			if (mode === "domain_allowlist") assertAllowedEmailDomain(input.email);

			const { name, email, password } = input;
			try {
				return await betterAuthApi.signUpEmail({ name, email, password });
			} catch (error) {
				// Failed sign-ups must not burn a shared invite.
				if (reservedInvite !== undefined && input.inviteToken) inviteExpiryById.set(input.inviteToken, reservedInvite);

				throw error;
			}
		});
	}

	async createAdmin(input: CreateAdminInput): Promise<Response> {
		// Opt-in hardening for exposed instances (SETUP_TOKEN_ENABLED=true). A
		// default home install completes setup straight from the wizard.
		if (this.tokenRequired && !constantTimeEquals(input.token ?? "", env.SETUP_TOKEN ?? "")) {
			throw new DomainError("forbidden", "Invalid first-run setup token", { code: "auth.setup_token_invalid" });
		}

		return await this.withExclusiveOperation(async () => {
			if (!(await this.isRequired()))
				throw new DomainError("conflict", "First-run setup has already been completed", { code: "auth.setup_completed" });

			const response = await betterAuthApi.signUpEmail({
				name: input.name,
				email: input.email,
				password: input.password,
			});

			if (!response.ok) throw await toAuthFailure(response);

			const user = await usersRepository.findByEmail(input.email);
			if (!user)
				throw new DomainError("internal", "First-run administrator was created without a user record", { code: "auth.setup_user_missing" });

			await usersRepository.promoteToAdmin(user.id);

			return response;
		});
	}

	async createAdminFromRequest(body: { name: string; email: string; password: string }, headers: Headers): Promise<Response> {
		return await runSafely(this, "createAdmin", () =>
			this.createAdmin({
				token: headers.get("x-setup-token"),
				name: body.name,
				email: body.email,
				password: body.password,
			}),
		);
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

		const token = env.SETUP_TOKEN;
		if (generatedSecrets.SETUP_TOKEN && token) {
			this.logger.warn(`First-run setup required. One-time setup token: ${token} — this message is shown once.`);

			return;
		}

		this.logger.warn("First-run setup required. Use the configured SETUP_TOKEN.");
	}
}

export const firstRunSetupService = new FirstRunSetupService();
