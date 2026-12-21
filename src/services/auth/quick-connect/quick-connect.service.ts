import {
	buildQuickConnectUrl,
	type LoginResponse,
	type QuickConnectCheckResponse,
	type QuickConnectGenerateResponse,
	type QuickConnectInitiateResponse,
	type QuickConnectRequestResponse,
	type User,
} from "@reelvault/sdk/common";

import { MINUTE } from "@/config/server/server.constants";
import { issueSession } from "@/integrations/better-auth/better-auth.session";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { runBeforeUserLogin } from "@/services/auth/auth.hooks";
import { toPublicUser } from "@/services/auth/auth.service";
import { revokeUserSession } from "@/services/auth/sessions/session-revocation.service";
import { assertTwoFactorLoginAllowed } from "@/services/auth/two-factor/two-factor.policy";
import { profileSessionLockService } from "@/services/users/profiles/profile-session-lock.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";
import { normalizeAccountRole } from "@/utils/auth/role.utils";
import { secureRandomInt } from "@/utils/crypto/crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { getStampedClientIp, isSameNetwork } from "@/utils/http/client-ip.utils";
import { rewriteCookieDomain } from "@/utils/http/cookie-domain.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { isExpired } from "@/utils/time/time.utils";

/** The profile identity the pairing and voucher flows need: its id and stored PIN hash (never the wire profile). */
export interface QuickConnectProfile {
	id: string;
	pin: string | null;
}

/** The device that started a pairing request, kept so the authorizer can see it and `check` can compare networks. */
export interface QuickConnectInitiator {
	userAgent: string | null;
	address: string | null;
	initiatedAt: Date;
}

export interface QuickConnectEntry {
	code: string;
	normalizedCode: string;
	secret: string;
	type: "device_pair" | "voucher";
	status: "pending" | "authenticated";
	/** Set on pairing entries only; a voucher is redeemed by the device that shows it. */
	initiator?: QuickConnectInitiator | undefined;
	/** Set while session creation is in-flight — blocks a second parallel authorize of the same code. */
	authorizing?: boolean | undefined;
	userId?: string | undefined;
	profileId?: string | undefined;
	/** Stored PIN hash of the authorized profile — copied so a redeemed voucher keeps the profile unlocked. */
	profilePin?: string | undefined;
	signedToken?: string | undefined;
	cookies?: string[] | undefined;
	/** Session created at authorize time; ended if the device never redeems it. */
	sessionId?: string | undefined;
	createdAt: Date;
	expiresAt: Date;
}

const EXPIRATION_MS = 15 * MINUTE;
const EXPIRATION_SECONDS = Math.floor(EXPIRATION_MS / 1000);
/**
 * Hard cap on pending entries. The 15-minute TTL alone lets a burst grow the
 * maps without bound; the oldest entry (closest to expiry) is evicted first.
 */
const MAX_PENDING_ENTRIES = 1000;
/** Crockford-ish alphabet without ambiguous characters (I/O/0/1). */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
/** Longest user agent kept from an initiating device; the rest is client-controlled text held in memory. */
const MAX_USER_AGENT_LENGTH = 512;

/** Native shells opt into receiving a JSON bearer token via this header. */
function isNativeClient(request: Request): boolean {
	return request.headers.get("x-client-shell") === "native";
}

function toInitiatorView(initiator: QuickConnectInitiator): NonNullable<QuickConnectRequestResponse["initiator"]> {
	return { userAgent: initiator.userAgent, address: initiator.address, initiatedAt: initiator.initiatedAt.toISOString() };
}

export class QuickConnectService {
	readonly serviceName = "QuickConnectService";
	readonly logger = createLogger("QuickConnectService");

	private readonly entries = new Map<string, QuickConnectEntry>();
	/** Secondary index: codes are looked up on every device poll — a linear scan over all entries ran per check. */
	private readonly entriesByCode = new Map<string, QuickConnectEntry>();
	private readonly sessionIssuer: typeof issueSession;

	constructor(sessionIssuer: typeof issueSession = issueSession) {
		this.sessionIssuer = sessionIssuer;
	}

	private async generateCode(): Promise<string> {
		// 8 chars from a 32-symbol alphabet ≈ 2^40 combinations — the old 6-digit
		// code (900k) was guessable within its 15-minute window.
		for (let attempt = 0; attempt < 20; attempt++) {
			let raw = "";
			for (let index = 0; index < CODE_LENGTH; index++) raw += CODE_ALPHABET[secureRandomInt(0, CODE_ALPHABET.length - 1)];

			if (!(await this.findByNormalizedCode(raw))) return `${raw.slice(0, 4)}-${raw.slice(4)}`;
		}

		throw new DomainError("internal", "Could not generate a unique quick-connect code", { code: "quick_connect.code_generation_failed" });
	}

	private normalizeCode(raw: string): string {
		return raw.replaceAll(/[^0-9a-zA-Z]/g, "").toUpperCase();
	}

	private async findByNormalizedCode(normalized: string): Promise<QuickConnectEntry | undefined> {
		const entry = this.entriesByCode.get(normalized);
		if (!entry) return undefined;

		if (isExpired(entry.expiresAt)) {
			// Expired but not yet swept: end the session it created and treat it as absent.
			await this.discardEntry(entry.secret);

			return undefined;
		}

		return entry;
	}

	/** Removes an entry from both indexes and returns it, without touching the session it created. */
	private removeEntry(secret: string): QuickConnectEntry | undefined {
		const entry = this.entries.get(secret);
		this.entries.delete(secret);
		if (entry) {
			const indexed = this.entriesByCode.get(entry.normalizedCode);
			if (indexed === entry) this.entriesByCode.delete(entry.normalizedCode);
		}

		return entry;
	}

	/**
	 * Removes an entry whose pairing code will never be redeemed and ends the session it
	 * created at authorize time. Without this, an authorized-but-never-polled TV leaves a
	 * live session (and its Devices entry) until the session policy expires it.
	 */
	private async discardEntry(secret: string): Promise<void> {
		const entry = this.removeEntry(secret);
		if (!(entry?.sessionId && entry.userId)) return;
		try {
			// The device never received the session, so the account's push devices are not its to remove.
			await revokeUserSession(entry.userId, entry.sessionId, undefined, { keepPushDevices: true });
		} catch (error) {
			// The entry is already gone from memory; the session policy is the backstop.
			this.logger.warn("Could not end an abandoned quick-connect session", { sessionId: entry.sessionId, error });
		}
	}

	/** Drops the pending codes of a deleted account: a voucher must not sign in a user that no longer exists. */
	async removeForUser(userId: string): Promise<void> {
		for (const [key, entry] of this.entries) {
			if (entry.userId === userId) await this.discardEntry(key);
		}
	}

	/** Drops the pending codes of a deleted profile: redeeming one would set a cookie for a profile that is gone. */
	async removeForProfile(profileId: string): Promise<void> {
		for (const [key, entry] of this.entries) {
			if (entry.profileId === profileId) await this.discardEntry(key);
		}
	}

	private async cleanupExpired(): Promise<void> {
		const now = new Date();
		for (const [key, entry] of this.entries) {
			if (entry.expiresAt <= now) await this.discardEntry(key);
		}
	}

	/** Runs beforeUserLogin before a quick-connect session is issued, so a refusal leaves no session behind. */
	private async runLoginHook(userId: string, request: Request): Promise<void> {
		if (!pluginHookBus.hasHandlers(PLUGIN_HOOK_NAMES.userLogin)) return;

		const user = await usersRepository.findById(userId);
		if (!user) return;

		await runBeforeUserLogin({ userId, email: user.email, ip: getStampedClientIp(request.headers), method: "quick-connect" });
	}

	private async createSessionAndCookies(
		userId: string,
		profileId: string | null | undefined,
		request: Request,
		knownUser?: User,
		profilePin?: string | null,
	): Promise<{ signedToken: string; cookies: string[]; user: User; sessionId?: string | undefined }> {
		let user: User;
		if (knownUser) {
			user = knownUser;
		} else {
			const row = await usersRepository.findById(userId);
			if (!row) {
				throw new DomainError("not_found", "User not found", { code: "quick_connect.user_not_found" });
			}

			user = {
				...row,
				role: normalizeAccountRole(row.role),
				createdAt: row.createdAt.toISOString(),
				updatedAt: row.updatedAt.toISOString(),
				banExpires: row.banExpires?.toISOString() ?? null,
			};
		}

		assertTwoFactorLoginAllowed(user);

		// The active profile reached this point only through the PIN-checked auth
		// middleware, so its stored PIN hash can safely seed the unlock cookie —
		// without it the paired device would receive a token that never matches
		// and silently fall back to "no profile".
		const { signedToken, cookies, sessionId } = await this.sessionIssuer(userId, profileId, profilePin, {
			ipAddress: getStampedClientIp(request.headers),
			userAgent: request.headers.get("user-agent"),
		});
		if (profileId) await profileSessionLockService.recordForProfile(sessionId, profileId);

		return { signedToken, cookies, user, sessionId };
	}

	/**
	 * TV / Device pairing flow: Initiates a pending session and displays a code to the user. The link encodes the code
	 * for a QR scan; it is built on the origin the caller reached the server by. The initiating device's user agent,
	 * stamped client address and time are kept with the code.
	 */
	initiate(origin: string, request: Request): Promise<QuickConnectInitiateResponse> {
		return runSafely(this, "initiate", async () => {
			const { entry, code } = await this.createPendingEntry("device_pair");
			entry.initiator = {
				userAgent: request.headers.get("user-agent")?.slice(0, MAX_USER_AGENT_LENGTH) ?? null,
				address: getStampedClientIp(request.headers),
				initiatedAt: entry.createdAt,
			};

			return {
				code,
				secret: entry.secret,
				expiresIn: EXPIRATION_SECONDS,
				url: buildQuickConnectUrl(origin, { kind: "pair", code }),
			};
		});
	}

	/**
	 * TV / Device polling: Checks if the pending code has been authorized.
	 */
	check(secret: string, request: Request): Promise<Response> {
		return runSafely(this, "check", async () => {
			const entry = this.entries.get(secret);
			if (!entry || isExpired(entry.expiresAt)) {
				// An expired pairing entry may still hold a session created at authorize time.
				if (entry) await this.discardEntry(secret);
				throw new DomainError("not_found", "Quick connect session expired or not found", { code: "quick_connect.session_expired" });
			}

			if (entry.status === "pending") {
				const responseData: QuickConnectCheckResponse = { authenticated: false };

				return Response.json(responseData);
			}

			// Checked before the entry is consumed, so a refused poll from elsewhere leaves the device's own poll working.
			if (!isSameNetwork(entry.initiator?.address, getStampedClientIp(request.headers))) {
				throw new DomainError("forbidden", "Quick connect must be completed from the network that started it", {
					code: "quick_connect.network_mismatch",
				});
			}

			this.removeEntry(secret);

			if (!entry.userId) {
				throw new DomainError("not_found", "User not associated with session", { code: "quick_connect.session_user_missing" });
			}

			const user = await usersRepository.findById(entry.userId);
			if (!user) {
				throw new DomainError("not_found", "User not found", { code: "quick_connect.user_not_found" });
			}

			const responseData: QuickConnectCheckResponse = {
				authenticated: true,
				user: toPublicUser({
					...user,
					role: normalizeAccountRole(user.role),
					createdAt: user.createdAt.toISOString(),
					updatedAt: user.updatedAt.toISOString(),
					banExpires: user.banExpires?.toISOString() ?? null,
				}),
				redirect: false,
				// Browser clients authenticate via the Set-Cookie session and must not
				// receive a JS-readable bearer token; native shells still need it.
				...(entry.signedToken && isNativeClient(request) ? { token: entry.signedToken } : {}),
			};

			return this.respondWithSessionCookies(responseData, entry.cookies, request);
		});
	}

	/** The pairing entry a code names. A voucher is redeemed by the device that shows it, so it is refused with the way to use it. */
	private async findPairingEntry(code: string): Promise<QuickConnectEntry> {
		const entry = await this.findByNormalizedCode(this.normalizeCode(code));

		if (entry?.type === "voucher") {
			throw new DomainError("validation", "This is a login code: redeem it on the device instead", {
				code: "quick_connect.code_requires_redeem",
			});
		}
		if (entry?.type !== "device_pair") {
			throw new DomainError("not_found", "Invalid or expired quick connect code", { code: "quick_connect.code_invalid" });
		}

		return entry;
	}

	/**
	 * Lets the signed-in user read who started a pending pairing code before authorizing it.
	 */
	getRequest(code: string): Promise<QuickConnectRequestResponse> {
		return runSafely(this, "getRequest", async () => {
			const entry = await this.findPairingEntry(code);
			if (entry.status !== "pending" || entry.authorizing) {
				throw new DomainError("validation", "Quick connect code has already been used", { code: "quick_connect.code_already_used" });
			}

			return {
				code: entry.code,
				initiator: toInitiatorView(entry.initiator ?? { userAgent: null, address: null, initiatedAt: entry.createdAt }),
			};
		});
	}

	/**
	 * Logged-in user authorizes a TV / Device pairing code.
	 */
	authorize(code: string, user: User, request: Request, profile?: QuickConnectProfile | null): Promise<{ success: boolean }> {
		return runSafely(this, "authorize", async () => {
			const entry = await this.findPairingEntry(code);

			// Synchronous claim: two concurrent authorizes of the same code must not
			// create two sessions (the pending check alone races across awaits).
			if (entry.status !== "pending" || entry.authorizing) {
				throw new DomainError("validation", "Quick connect code has already been used", { code: "quick_connect.code_already_used" });
			}

			entry.authorizing = true;

			try {
				// The login hook must refuse before the session is issued.
				if (pluginHookBus.hasHandlers(PLUGIN_HOOK_NAMES.userLogin)) {
					await runBeforeUserLogin({
						userId: user.id,
						email: user.email,
						ip: getStampedClientIp(request.headers),
						method: "quick-connect",
					});
				}
				// The caller already holds the user row — skip the second read.
				const { signedToken, cookies, sessionId } = await this.createSessionAndCookies(user.id, profile?.id, request, user, profile?.pin);
				// The entry can be discarded while the session is being created (expiry, sweep,
				// eviction, account/profile deletion). Never keep a session whose pairing entry
				// is gone: end it and refuse, exactly like a consumed code.
				if (this.entries.get(entry.secret) !== entry) {
					if (sessionId) await revokeUserSession(user.id, sessionId, undefined, { keepPushDevices: true });
					throw new DomainError("validation", "Quick connect code has already been used", { code: "quick_connect.code_already_used" });
				}

				entry.status = "authenticated";
				entry.userId = user.id;
				entry.profileId = profile?.id;
				entry.signedToken = signedToken;
				entry.cookies = cookies;
				entry.sessionId = sessionId;
			} catch (error) {
				entry.authorizing = false;
				throw error;
			}

			return { success: true };
		});
	}

	/**
	 * Voucher flow: Logged-in user generates a quick login code directly from their account/profile.
	 */
	generate(user: User, profile?: QuickConnectProfile | null): Promise<QuickConnectGenerateResponse> {
		return runSafely(this, "generate", async () => {
			const { code } = await this.createPendingEntry("voucher", {
				userId: user.id,
				profileId: profile?.id,
				profilePin: profile?.pin ?? undefined,
			});

			return {
				code,
				expiresIn: EXPIRATION_SECONDS,
			};
		});
	}

	/** Registers a fresh pending entry — shared by the pairing and voucher flows. */
	private async createPendingEntry(
		type: QuickConnectEntry["type"],
		owner?: { userId: string; profileId?: string | undefined; profilePin?: string | undefined },
	): Promise<{ entry: QuickConnectEntry; code: string }> {
		await this.cleanupExpired();
		// Map iteration order is insertion order, so the first key is the oldest entry.
		if (this.entries.size >= MAX_PENDING_ENTRIES) {
			const oldest = this.entries.keys().next().value;
			if (oldest !== undefined) await this.discardEntry(oldest);
		}

		const code = await this.generateCode();
		const secret = crypto.randomUUID();
		const now = new Date();

		const entry: QuickConnectEntry = {
			code,
			normalizedCode: this.normalizeCode(code),
			secret,
			type,
			status: "pending",
			...(owner?.userId ? { userId: owner.userId } : {}),
			...(owner?.profileId ? { profileId: owner.profileId } : {}),
			...(owner?.profilePin ? { profilePin: owner.profilePin } : {}),
			createdAt: now,
			expiresAt: new Date(now.getTime() + EXPIRATION_MS),
		};

		this.entries.set(secret, entry);
		this.entriesByCode.set(entry.normalizedCode, entry);

		return { entry, code };
	}

	/**
	 * Device redeems a voucher code generated by an account/profile.
	 */
	redeem(code: string, request: Request): Promise<Response> {
		return runSafely(this, "redeem", async () => {
			const normalized = this.normalizeCode(code);
			const entry = await this.findByNormalizedCode(normalized);

			// A TV's pairing code is authorized from a signed-in device, so it is refused here with the way to use it.
			if (entry?.type === "device_pair") {
				throw new DomainError("validation", "This is a TV pairing code: authorize it from a signed-in device instead", {
					code: "quick_connect.code_requires_authorize",
				});
			}
			if (entry?.type !== "voucher" || !entry.userId) {
				throw new DomainError("not_found", "Invalid or expired login code", { code: "quick_connect.voucher_invalid" });
			}

			if (entry.status !== "pending") {
				throw new DomainError("validation", "Login code has already been used", { code: "quick_connect.voucher_already_used" });
			}

			// Invalidate voucher immediately so it's one-time use
			this.removeEntry(entry.secret);

			// The profile may have been deleted after the voucher was minted; signing in with its id
			// would set a cookie pointing at a profile that no longer exists.
			const profileId =
				entry.profileId && (await profilesRepository.findByUserAndId(entry.userId, entry.profileId)) ? entry.profileId : undefined;

			// awaits: sequential — the login hook must refuse before the session is issued.
			await this.runLoginHook(entry.userId, request);
			const { signedToken, cookies, user } = await this.createSessionAndCookies(
				entry.userId,
				profileId,
				request,
				undefined,
				profileId ? entry.profilePin : undefined,
			);
			pluginEventBus.publish("user.logged-in", { userId: user.id, method: "quick-connect" });

			const responseData: LoginResponse = {
				token: signedToken,
				user: toPublicUser(user),
				redirect: false,
			};

			return this.respondWithSessionCookies(responseData, cookies, request);
		});
	}

	/** JSON response carrying the session cookies, with the request's cookie-domain rewrite applied. */
	private respondWithSessionCookies(responseData: unknown, cookies: readonly string[] | undefined, request: Request): Response {
		const headers = new Headers({ "Content-Type": "application/json" });
		for (const cookie of cookies ?? []) {
			headers.append("Set-Cookie", cookie);
		}

		return rewriteCookieDomain(
			new Response(JSON.stringify(responseData), { status: 200, headers }),
			request.headers.get("origin"),
			request.headers.get("host"),
		);
	}
}

export const quickConnectService = new QuickConnectService();
