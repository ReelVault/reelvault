import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import type { User } from "@reelvault/sdk/common";
import { rejectPluginHook } from "@reelvault/sdk/plugin";

import { systemSettingsStore } from "@/config/system-settings.store";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";
import { CLIENT_IP_HEADER } from "@/utils/http/client-ip.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import {
	insertProfilePolicies,
	insertProfiles,
	insertPushDevices,
	insertSessions,
	insertUsers,
	selectProfileSessionLocks,
	selectPushDevices,
	selectSessions,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { type QuickConnectProfile, QuickConnectService } from "./quick-connect.service";

const CODE_REGEX = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const PUBLIC_ORIGIN = "https://reelvault.example";
const TV_ADDRESS = "192.0.2.10";

const { client } = useTestDatabase();

const hookUnsubscribers: Array<() => void> = [];
const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const unsubscribe of hookUnsubscribers.splice(0)) unsubscribe();
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

/** Delegates to the real repository while recording lookups, so a skipped lookup is directly observable. */
function countingUserLookups() {
	const realFindById = usersRepository.findById.bind(usersRepository);
	const lookups = stubMethod(usersRepository, "findById", (userId: Parameters<typeof realFindById>[0]) => realFindById(userId));
	stubs.push(lookups);

	return lookups;
}

const mockUser: User = {
	id: "qc-user-123",
	name: "QC Test User",
	email: "qc@example.com",
	emailVerified: true,
	image: null,
	role: "user",
	twoFactorEnabled: false,
	banned: false,
	banReason: null,
	banExpires: null,
	sessionLifetimeSeconds: null,
	sessionIdleSeconds: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

const mockProfile: QuickConnectProfile = {
	id: "qc-profile-456",
	pin: null,
};

const mockIssueSession = (_userId: string, profileId?: string | null) => {
	const cookies = ["better-auth.session_token=mock-token.sig; Path=/; HttpOnly"];
	if (profileId) {
		cookies.push(`current_profile_id=${profileId}; Path=/; SameSite=Lax`);
	}

	return Promise.resolve({
		signedToken: "mock-token.sig",
		cookies,
	});
};

/** A request as the client-ip middleware leaves it: the stamped address when the address is known. */
function requestFrom(address: string | null, headers: Record<string, string> = {}): Request {
	return new Request("http://localhost/quick-connect", {
		headers: address === null ? headers : { ...headers, [CLIENT_IP_HEADER]: address },
	});
}

// The service loads the caller's user by id when it answers a poll or redeems a voucher.
beforeEach(async () => {
	await insertUsers(client(), { id: mockUser.id, name: mockUser.name, email: mockUser.email, emailVerified: true });
});

describe("quickConnectService TV pairing", () => {
	test("TV device pairing flow: initiate, poll pending, authorize, poll authenticated", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const tv = requestFrom(TV_ADDRESS, { "x-client-shell": "native" });

		// 1. Initiate pairing
		const init = await service.initiate(PUBLIC_ORIGIN, tv);
		expect(init.code).toMatch(CODE_REGEX);
		expect(init.expiresIn).toBe(900);

		// 2. Poll before authorization
		const pendingRes = await service.check(init.secret, tv);
		const pendingData = (await pendingRes.json()) as { authenticated: boolean };
		expect(pendingData).toEqual({ authenticated: false });

		// 3. Authorize with code
		const authResult = await service.authorize(init.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);
		expect(authResult).toEqual({ success: true });

		// 4. Poll after authorization
		const authRes = await service.check(init.secret, tv);
		expect(authRes.status).toBe(200);
		const authData = (await authRes.json()) as { authenticated: boolean; token: string; user: { id: string } };
		expect(authData.authenticated).toBe(true);
		expect(authData.user.id).toBe(mockUser.id);
		expect(authRes.headers.get("set-cookie")).toContain("better-auth.session_token=");
		expect(authRes.headers.get("set-cookie")).toContain("current_profile_id=qc-profile-456");

		// 5. Poll again should fail because entry was consumed
		await expect(service.check(init.secret, tv)).rejects.toMatchObject({
			category: "not_found",
			code: "quick_connect.session_expired",
		});
	});

	test("returns the JSON token to native polls and omits it for browser polls", async () => {
		const service = new QuickConnectService(mockIssueSession);

		const nativeTv = requestFrom(TV_ADDRESS, { "x-client-shell": "native" });
		const nativePair = await service.initiate(PUBLIC_ORIGIN, nativeTv);
		await service.authorize(nativePair.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);
		const nativeRes = await service.check(nativePair.secret, nativeTv);
		expect(((await nativeRes.json()) as { token?: string }).token).toBe("mock-token.sig");

		const browserTv = requestFrom(TV_ADDRESS);
		const browserPair = await service.initiate(PUBLIC_ORIGIN, browserTv);
		await service.authorize(browserPair.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);
		const browserRes = await service.check(browserPair.secret, browserTv);
		const browserData = (await browserRes.json()) as { authenticated: boolean; token?: string };
		expect(browserData.authenticated).toBe(true);
		expect(browserData.token).toBeUndefined();
		expect(browserRes.headers.get("set-cookie")).toContain("better-auth.session_token=");
	});

	test("initiate returns a QR link that carries the pairing code on the public origin", async () => {
		const service = new QuickConnectService(mockIssueSession);

		const init = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));

		expect(init.url).toBe(`https://reelvault.example/quick-connect#code=${init.code}`);
	});
});

describe("quickConnectService vouchers and codes", () => {
	test("Voucher flow: generate, redeem, and prevent double redemption", async () => {
		const service = new QuickConnectService(mockIssueSession);

		// 1. Generate voucher code
		const gen = await service.generate(mockUser, mockProfile);
		expect(gen.code).toMatch(CODE_REGEX);
		expect(gen.expiresIn).toBe(900);

		// 2. Redeem voucher code
		const req = new Request("http://localhost/redeem");
		const redeemRes = await service.redeem(gen.code, req);
		expect(redeemRes.status).toBe(200);
		const redeemData = (await redeemRes.json()) as { token: string; user: { id: string } };
		expect(redeemData.user.id).toBe(mockUser.id);
		expect(redeemRes.headers.get("set-cookie")).toContain("better-auth.session_token=");

		// 3. Second redemption should fail (one-time use)
		await expect(service.redeem(gen.code, req)).rejects.toMatchObject({ category: "not_found", code: "quick_connect.voucher_invalid" });
	});

	test("Rejects invalid codes", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const req = new Request("http://localhost/redeem");
		await expect(service.redeem("000-000", req)).rejects.toMatchObject({ category: "not_found", code: "quick_connect.voucher_invalid" });
		await expect(service.authorize("000-000", mockUser, requestFrom(TV_ADDRESS))).rejects.toMatchObject({
			category: "not_found",
			code: "quick_connect.code_invalid",
		});
	});

	test("redeem refuses a TV pairing code with the authorize hint and leaves it authorizable", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const pair = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));

		await expect(service.redeem(pair.code, new Request("http://localhost/redeem"))).rejects.toMatchObject({
			category: "validation",
			code: "quick_connect.code_requires_authorize",
		});
		expect(await service.authorize(pair.code, mockUser, requestFrom(TV_ADDRESS), mockProfile)).toEqual({ success: true });
	});

	test("authorize refuses a login code with the redeem hint and leaves it redeemable", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const voucher = await service.generate(mockUser, mockProfile);

		await expect(service.authorize(voucher.code, mockUser, requestFrom(TV_ADDRESS), mockProfile)).rejects.toMatchObject({
			category: "validation",
			code: "quick_connect.code_requires_redeem",
		});
		const redeemed = await service.redeem(voucher.code, new Request("http://localhost/redeem"));
		expect(((await redeemed.json()) as { user: { id: string } }).user.id).toBe(mockUser.id);
	});
});

describe("quickConnectService initiator", () => {
	test("shows the authorizer the initiating device's user agent, address and time", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const before = Date.now();

		const init = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS, { "user-agent": "ReelVault TV/2.1" }));
		const view = await service.getRequest(init.code);

		expect(view.code).toBe(init.code);
		expect(view.initiator).toMatchObject({ userAgent: "ReelVault TV/2.1", address: TV_ADDRESS });
		const initiatedAt = Date.parse(view.initiator?.initiatedAt ?? "");
		expect(initiatedAt).toBeGreaterThanOrEqual(before);
		expect(initiatedAt).toBeLessThanOrEqual(Date.now());
	});

	test("reports a null user agent and address when the initiating request carries neither", async () => {
		const service = new QuickConnectService(mockIssueSession);

		const init = await service.initiate(PUBLIC_ORIGIN, requestFrom(null));

		expect((await service.getRequest(init.code)).initiator).toMatchObject({ userAgent: null, address: null });
	});

	test("keeps at most 512 characters of the initiating user agent", async () => {
		const service = new QuickConnectService(mockIssueSession);

		const init = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS, { "user-agent": "a".repeat(600) }));

		expect((await service.getRequest(init.code)).initiator?.userAgent).toBe("a".repeat(512));
	});

	test("getRequest refuses an unknown code as not found", async () => {
		const service = new QuickConnectService(mockIssueSession);

		await expect(service.getRequest("000-000")).rejects.toMatchObject({ category: "not_found", code: "quick_connect.code_invalid" });
	});

	test("getRequest refuses a code that has already been authorized", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const init = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));
		await service.authorize(init.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);

		await expect(service.getRequest(init.code)).rejects.toMatchObject({ category: "validation", code: "quick_connect.code_already_used" });
	});

	test("getRequest refuses a login code with the redeem hint", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const voucher = await service.generate(mockUser, mockProfile);

		await expect(service.getRequest(voucher.code)).rejects.toMatchObject({
			category: "validation",
			code: "quick_connect.code_requires_redeem",
		});
	});
});

describe("quickConnectService network check", () => {
	test("refuses a poll from another network and keeps the code for the device's own poll", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const init = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));
		await service.authorize(init.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);

		await expect(service.check(init.secret, requestFrom("198.51.100.7"))).rejects.toMatchObject({
			category: "forbidden",
			code: "quick_connect.network_mismatch",
		});
		const ownPoll = await service.check(init.secret, requestFrom(TV_ADDRESS));
		expect(((await ownPoll.json()) as { authenticated: boolean }).authenticated).toBe(true);
	});

	test("accepts a poll from another address in the initiator's IPv4 /24", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const init = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));
		await service.authorize(init.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);

		const res = await service.check(init.secret, requestFrom("192.0.2.200"));
		expect(((await res.json()) as { authenticated: boolean }).authenticated).toBe(true);
	});

	test("refuses a poll from an IPv6 address outside the initiator's /64", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const init = await service.initiate(PUBLIC_ORIGIN, requestFrom("2001:db8:1:2::10"));
		await service.authorize(init.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);

		await expect(service.check(init.secret, requestFrom("2001:db8:1:3::10"))).rejects.toMatchObject({
			code: "quick_connect.network_mismatch",
		});
	});

	test("accepts a poll from another IPv6 address in the initiator's /64", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const init = await service.initiate(PUBLIC_ORIGIN, requestFrom("2001:db8:1:2::10"));
		await service.authorize(init.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);

		const res = await service.check(init.secret, requestFrom("2001:db8:1:2:ffff::20"));
		expect(((await res.json()) as { authenticated: boolean }).authenticated).toBe(true);
	});

	test("refuses a poll whose own address is unknown", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const init = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));
		await service.authorize(init.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);

		await expect(service.check(init.secret, requestFrom(null))).rejects.toMatchObject({
			category: "forbidden",
			code: "quick_connect.network_mismatch",
		});
	});

	test("accepts a loopback poll for a loopback pairing", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const init = await service.initiate(PUBLIC_ORIGIN, requestFrom("127.0.0.1"));
		await service.authorize(init.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);

		const res = await service.check(init.secret, requestFrom("::1"));
		expect(((await res.json()) as { authenticated: boolean }).authenticated).toBe(true);
	});
});

describe("quickConnectService pending entries and PIN", () => {
	test("bounds pending entries and evicts the oldest when the cap is hit", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const tv = requestFrom(TV_ADDRESS);
		let firstSecret = "";
		let lastSecret = "";
		for (let index = 0; index < 1001; index++) {
			const init = await service.initiate(PUBLIC_ORIGIN, tv);
			if (index === 0) firstSecret = init.secret;
			lastSecret = init.secret;
		}

		await expect(service.check(firstSecret, tv)).rejects.toMatchObject({ code: "quick_connect.session_expired" });
		const lastResponse = await service.check(lastSecret, tv);
		expect(await lastResponse.json()).toEqual({ authenticated: false });
	});

	test("forwards the stored profile PIN to the session issuer", async () => {
		const issued: Array<[string, string | null | undefined, string | null | undefined]> = [];
		const issuer = (userId: string, profileId?: string | null, profilePin?: string | null) => {
			issued.push([userId, profileId, profilePin]);

			return Promise.resolve({ signedToken: "token.sig", cookies: [] as string[] });
		};
		const pinProfile: QuickConnectProfile = { ...mockProfile, pin: "hashed-pin" };
		await insertProfiles(client(), { id: pinProfile.id, userId: mockUser.id, name: "PIN profile" });
		const service = new QuickConnectService(issuer);

		const pair = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));
		await service.authorize(pair.code, mockUser, requestFrom(TV_ADDRESS), pinProfile);
		const voucher = await service.generate(mockUser, pinProfile);
		await service.redeem(voucher.code, new Request("http://localhost/redeem"));

		expect(issued).toEqual([
			[mockUser.id, pinProfile.id, "hashed-pin"],
			[mockUser.id, pinProfile.id, "hashed-pin"],
		]);
	});

	test("redeem signs in without a profile when the voucher's profile was deleted", async () => {
		const issued: Array<[string, string | null | undefined]> = [];
		const service = new QuickConnectService((userId, profileId) => {
			issued.push([userId, profileId]);

			return Promise.resolve({ signedToken: "token.sig", cookies: [] as string[] });
		});
		await insertProfiles(client(), { id: mockProfile.id, userId: mockUser.id, name: "Short-lived" });
		const voucher = await service.generate(mockUser, mockProfile);
		await profilesRepository.deleteOwned({ profileId: mockProfile.id, userId: mockUser.id });

		await service.redeem(voucher.code, requestFrom(TV_ADDRESS));

		expect(issued).toEqual([[mockUser.id, undefined]]);
	});

	test("removing a profile drops its pending voucher, which then cannot be redeemed", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const voucher = await service.generate(mockUser, mockProfile);

		await service.removeForProfile(mockProfile.id);

		await expect(service.redeem(voucher.code, requestFrom(TV_ADDRESS))).rejects.toMatchObject({
			code: "quick_connect.voucher_invalid",
		});
	});

	test("removing an account drops its pending voucher, which then cannot be redeemed", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const voucher = await service.generate(mockUser, null);

		await service.removeForUser(mockUser.id);

		await expect(service.redeem(voucher.code, requestFrom(TV_ADDRESS))).rejects.toMatchObject({
			code: "quick_connect.voucher_invalid",
		});
	});
});

interface IssuedPairing {
	service: QuickConnectService;
	pair: { code: string; secret: string };
	tv: Request;
}

/** Authorizes a pairing code whose session row already exists, returning the live service. */
async function authorizePairing(
	sessionId: string,
	issuer?: () => Promise<{ signedToken: string; cookies: string[]; sessionId?: string | undefined }>,
): Promise<IssuedPairing> {
	await insertSessions(client(), {
		id: sessionId,
		userId: mockUser.id,
		token: `${sessionId}-token`,
		expiresAt: new Date(Date.now() + 86_400_000),
	});
	const service = new QuickConnectService(issuer ?? (() => Promise.resolve({ signedToken: `${sessionId}.sig`, cookies: [], sessionId })));
	const tv = requestFrom(TV_ADDRESS);
	const pair = await service.initiate(PUBLIC_ORIGIN, tv);
	await service.authorize(pair.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);

	return { service, pair, tv };
}

/** Runs with the clock past the 15-minute pairing TTL, then restores the real clock. */
async function withExpiredPairing(run: () => Promise<void>): Promise<void> {
	setSystemTime(new Date(Date.now() + 16 * 60_000));
	try {
		await run();
	} finally {
		setSystemTime();
	}
}

async function sessionIds(): Promise<string[]> {
	return (await selectSessions(client())).map((row) => row.id);
}

describe("quickConnectService session policy", () => {
	test("a pairing issued inside a switch-locked profile records the session lock", async () => {
		await insertSessions(client(), {
			id: "qc-session-lock",
			userId: mockUser.id,
			token: "qc-session-lock-token",
			expiresAt: new Date(Date.now() + 86_400_000),
		});
		await insertProfilePolicies(client(), {
			id: "policy-lock",
			name: "Locked",
			rules: { "profiles.lockSwitching": true },
		});
		await insertProfiles(client(), { id: "profile-lock", userId: mockUser.id, name: "Locked", policyId: "policy-lock" });
		const service = new QuickConnectService(() => Promise.resolve({ signedToken: "token.sig", cookies: [], sessionId: "qc-session-lock" }));
		const pair = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));

		await service.authorize(pair.code, mockUser, requestFrom(TV_ADDRESS), { id: "profile-lock", pin: null });

		expect(await selectProfileSessionLocks(client())).toMatchObject([{ sessionId: "qc-session-lock", profileId: "profile-lock" }]);
	});
});

describe("quickConnectService pairing discard", () => {
	test("ends the session of a pairing code that is never redeemed", async () => {
		await insertSessions(client(), {
			id: "qc-abandoned-session",
			userId: mockUser.id,
			token: "qc-abandoned-token",
			expiresAt: new Date(Date.now() + 86_400_000),
		});
		await insertPushDevices(client(), { id: "qc-push", userId: mockUser.id, platform: "android", token: "push-token" });
		const service = new QuickConnectService(() =>
			Promise.resolve({ signedToken: "abandoned.sig", cookies: [], sessionId: "qc-abandoned-session" }),
		);
		const pair = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));
		await service.authorize(pair.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);

		await service.removeForProfile(mockProfile.id);

		expect((await selectSessions(client())).map((row) => row.id)).not.toContain("qc-abandoned-session");
		// The session never reached the TV, so the account's push registration stays.
		expect((await selectPushDevices(client())).map((row) => row.id)).toContain("qc-push");
	});

	test("keeps the session once the paired device redeemed it", async () => {
		await insertSessions(client(), {
			id: "qc-redeemed-session",
			userId: mockUser.id,
			token: "qc-redeemed-token",
			expiresAt: new Date(Date.now() + 86_400_000),
		});
		const service = new QuickConnectService(() =>
			Promise.resolve({ signedToken: "redeemed.sig", cookies: [], sessionId: "qc-redeemed-session" }),
		);
		const pair = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));
		await service.authorize(pair.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);
		await service.check(pair.secret, requestFrom(TV_ADDRESS));

		await service.removeForProfile(mockProfile.id);

		expect((await selectSessions(client())).map((row) => row.id)).toContain("qc-redeemed-session");
	});
});

describe("quickConnectService pairing expiry and races", () => {
	test("ends the session of a pairing code discarded for its account", async () => {
		const { service } = await authorizePairing("qc-session-user");

		await service.removeForUser(mockUser.id);

		expect(await sessionIds()).not.toContain("qc-session-user");
	});

	test("ends the session of a pairing code that expired before the TV polled", async () => {
		const { service, pair, tv } = await authorizePairing("qc-session-expired-poll");

		await withExpiredPairing(async () => {
			await expect(service.check(pair.secret, tv)).rejects.toMatchObject({ code: "quick_connect.session_expired" });
		});

		expect(await sessionIds()).not.toContain("qc-session-expired-poll");
	});

	test("ends the session of a pairing code swept when the next code is created", async () => {
		const { service } = await authorizePairing("qc-session-swept");

		await withExpiredPairing(async () => {
			await service.generate(mockUser, null);
		});

		expect(await sessionIds()).not.toContain("qc-session-swept");
	});

	test("ends the session of a pairing code dropped by its expired lookup", async () => {
		const { service, pair } = await authorizePairing("qc-session-expired-lookup");

		await withExpiredPairing(async () => {
			await expect(service.getRequest(pair.code)).rejects.toMatchObject({ code: "quick_connect.code_invalid" });
		});

		expect(await sessionIds()).not.toContain("qc-session-expired-lookup");
	});

	test("ends the session of the oldest pairing code when the pending cap evicts it", async () => {
		const { service } = await authorizePairing("qc-session-evicted");
		for (let index = 0; index < 1000; index++) await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));

		expect(await sessionIds()).not.toContain("qc-session-evicted");
	});

	test("a pairing discarded while its session is being created does not leave it behind", async () => {
		await insertSessions(client(), {
			id: "qc-session-race",
			userId: mockUser.id,
			token: "qc-session-race-token",
			expiresAt: new Date(Date.now() + 86_400_000),
		});
		let release!: (issued: { signedToken: string; cookies: string[]; sessionId: string }) => void;
		let issuerStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			issuerStarted = resolve;
		});
		const pending = new Promise<{ signedToken: string; cookies: string[]; sessionId: string }>((resolve) => {
			release = resolve;
		});
		const service = new QuickConnectService(() => {
			issuerStarted();

			return pending;
		});
		const tv = requestFrom(TV_ADDRESS);
		const pair = await service.initiate(PUBLIC_ORIGIN, tv);
		const authorizing = service.authorize(pair.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);
		await started;
		// Expire the entry while authorize is between its claim and its session bookkeeping.
		await withExpiredPairing(async () => {
			await expect(service.check(pair.secret, tv)).rejects.toMatchObject({ code: "quick_connect.session_expired" });
		});
		release({ signedToken: "race.sig", cookies: [], sessionId: "qc-session-race" });

		await expect(authorizing).rejects.toMatchObject({ code: "quick_connect.code_already_used" });
		expect(await sessionIds()).not.toContain("qc-session-race");
	});
});

describe("quickConnectService two-factor policy", () => {
	test("refuses issuing a session for an account that two-factor enforcement requires to enroll", async () => {
		systemSettingsStore.setRuntimeValue("auth.enforceTwoFactor", false);
		systemSettingsStore.setRuntimeValue("auth.twoFactorMode", "all");
		const issued: string[] = [];
		const service = new QuickConnectService((userId) => {
			issued.push(userId);

			return Promise.resolve({ signedToken: "token.sig", cookies: [] });
		});
		const pair = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));

		await expect(service.authorize(pair.code, mockUser, requestFrom(TV_ADDRESS), mockProfile)).rejects.toMatchObject({
			category: "forbidden",
			code: "auth.two_factor_required",
		});
		expect(issued).toEqual([]);
	});

	test("issues a session to a two-factor-enabled account without asking the TV for a code", async () => {
		systemSettingsStore.setRuntimeValue("auth.enforceTwoFactor", false);
		systemSettingsStore.setRuntimeValue("auth.twoFactorMode", "all");
		const issued: string[] = [];
		const service = new QuickConnectService((userId) => {
			issued.push(userId);

			return Promise.resolve({ signedToken: "token.sig", cookies: [] });
		});
		const pair = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));

		// Trusted transfer: the authorizing device already passed the second factor; the TV cannot type a code.
		expect(await service.authorize(pair.code, { ...mockUser, twoFactorEnabled: true }, requestFrom(TV_ADDRESS), mockProfile)).toEqual({
			success: true,
		});
		expect(issued).toEqual([mockUser.id]);
	});
});

describe("quickConnectService login hook", () => {
	test("runs beforeUserLogin with the quick-connect method before a pairing session is issued", async () => {
		const seen: Array<{ userId: string; email: string; ip: string | null; method: string }> = [];
		hookUnsubscribers.push(
			pluginHookBus.register("quick-connect-plugin", "beforeUserLogin", ({ candidate }) => {
				seen.push({ userId: candidate.userId, email: candidate.email, ip: candidate.ip, method: candidate.method });
				return undefined;
			}),
		);
		const service = new QuickConnectService(mockIssueSession);
		const pair = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));

		await service.authorize(pair.code, mockUser, requestFrom(TV_ADDRESS), mockProfile);

		expect(seen).toEqual([{ userId: mockUser.id, email: mockUser.email, ip: TV_ADDRESS, method: "quick-connect" }]);
	});

	test("authorizes a pairing when no login hook is registered and the request carries no stamped address", async () => {
		const service = new QuickConnectService(mockIssueSession);
		const pair = await service.initiate(PUBLIC_ORIGIN, requestFrom(null));

		expect(await service.authorize(pair.code, mockUser, requestFrom(null), mockProfile)).toEqual({ success: true });
	});

	test("a rejected login hook refuses the pairing and leaves the code authorizable", async () => {
		hookUnsubscribers.push(
			pluginHookBus.register("quick-connect-plugin", "beforeUserLogin", () => {
				rejectPluginHook("sign-in outside allowed hours");
			}),
		);
		const service = new QuickConnectService(mockIssueSession);
		const pair = await service.initiate(PUBLIC_ORIGIN, requestFrom(TV_ADDRESS));

		await expect(service.authorize(pair.code, mockUser, requestFrom(TV_ADDRESS), mockProfile)).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
		});

		for (const unsubscribe of hookUnsubscribers.splice(0)) unsubscribe();
		expect(await service.authorize(pair.code, mockUser, requestFrom(TV_ADDRESS), mockProfile)).toEqual({ success: true });
	});

	test("redeem skips the login-hook user lookup when no login hook is registered", async () => {
		const lookups = countingUserLookups();
		const service = new QuickConnectService(mockIssueSession);
		const voucher = await service.generate(mockUser, mockProfile);

		const redeemed = await service.redeem(voucher.code, requestFrom(TV_ADDRESS));
		const body = (await redeemed.json()) as { token: string; user: { id: string } };

		expect(redeemed.status).toBe(200);
		expect(body.token).toBe("mock-token.sig");
		expect(body.user.id).toBe(mockUser.id);
		// The one remaining lookup loads the user the new session is issued for.
		expect(lookups.calls).toEqual([[mockUser.id]]);
	});

	test("redeem passes the stored user to the login hook before a session is issued", async () => {
		const lookups = countingUserLookups();
		const seen: Array<{ userId: string; email: string; ip: string | null; method: string }> = [];
		hookUnsubscribers.push(
			pluginHookBus.register("quick-connect-plugin", "beforeUserLogin", ({ candidate }) => {
				seen.push({ userId: candidate.userId, email: candidate.email, ip: candidate.ip, method: candidate.method });
				return undefined;
			}),
		);
		const service = new QuickConnectService(mockIssueSession);
		const voucher = await service.generate(mockUser, mockProfile);

		const redeemed = await service.redeem(voucher.code, requestFrom(TV_ADDRESS));
		const body = (await redeemed.json()) as { token: string; user: { id: string } };

		expect(redeemed.status).toBe(200);
		expect(body.user.id).toBe(mockUser.id);
		expect(seen).toEqual([{ userId: mockUser.id, email: mockUser.email, ip: TV_ADDRESS, method: "quick-connect" }]);
		// The hook lookup, then the lookup that loads the session user.
		expect(lookups.calls).toEqual([[mockUser.id], [mockUser.id]]);
	});

	test("redeem refuses the session when the login hook rejects it", async () => {
		const lookups = countingUserLookups();
		const issued: string[] = [];
		hookUnsubscribers.push(
			pluginHookBus.register("quick-connect-plugin", "beforeUserLogin", () => {
				rejectPluginHook("sign-in outside allowed hours");
			}),
		);
		const service = new QuickConnectService((userId) => {
			issued.push(userId);

			return Promise.resolve({ signedToken: "mock-token.sig", cookies: [] as string[] });
		});
		const voucher = await service.generate(mockUser, mockProfile);

		await expect(service.redeem(voucher.code, requestFrom(TV_ADDRESS))).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
		});
		expect(issued).toEqual([]);
		expect(lookups.calls).toEqual([[mockUser.id]]);
	});
});
