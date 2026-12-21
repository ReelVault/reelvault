import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { cookieSchemeMiddleware } from "@/api/middleware/http/cookie-scheme.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { env } from "@/config/env.config";
import { wsProtocol } from "@/modules/realtime/ws-protocol.service";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { hashProfilePin } from "@/utils/crypto/crypto.utils";
import { profilePinFingerprint, signProfileUnlock } from "@/utils/profiles/profile-unlock.utils";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { eventsRoutes, isAdminRealtimeSocket } from "./events.routes";

const { client } = useTestDatabase();
const handshakeApp = new Elysia().use(cookieSchemeMiddleware).use(domainErrorsMiddleware).use(eventsRoutes);
const stubs: MethodStub[] = [];
let validUnlock = "";

beforeEach(async () => {
	await insertUsers(client(), { id: "user-admin", name: "Admin", email: "admin@example.test", emailVerified: true, role: "admin" });
	await insertProfilePolicies(client(), { id: "policy-locked", name: "Locked", rules: { "profiles.lockSwitching": true } });
	const pin = (await hashProfilePin("1234")) ?? "";
	await insertProfiles(client(), [
		{ id: "profile-locked", userId: "user-admin", name: "Locked", policyId: "policy-locked" },
		{ id: "profile-open", userId: "user-admin", name: "Open" },
		{ id: "profile-pin", userId: "user-admin", name: "Pin", pin },
	]);
	validUnlock = signProfileUnlock("profile-pin", "user-admin-session", env.BETTER_AUTH_SECRET, profilePinFingerprint(pin));
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	clearRateLimitBuckets();
	profilesRepository.invalidateCached("profile-locked");
	profilesRepository.invalidateCached("profile-open");
	profilesRepository.invalidateCached("profile-pin");
});

test("an administrator on a profile whose policy locks switching gets no admin-only realtime events", async () => {
	expect(await isAdminRealtimeSocket("admin", "profile-locked")).toBe(false);
});

test("an administrator on an unrestricted profile gets admin-only realtime events", async () => {
	expect(await isAdminRealtimeSocket("admin", "profile-open")).toBe(true);
});

test("a read-only API key gets no admin-only realtime events for an administrator", async () => {
	expect(await isAdminRealtimeSocket("admin", "profile-open", "read_only")).toBe(false);
});

const SESSION_COOKIE = "better-auth.session_token=events-handshake-token";
const PIN_QUERY = "/events/ws?profileId=profile-pin";
const OPEN_QUERY = "/events/ws?profileId=profile-open";

/** A handshake through the real router and guards, signed in as the seeded administrator. Past the guard, `handle` has no server to upgrade to, so Elysia answers 400 with text — the marker that the handshake was not refused. */
async function handshake(path: string, cookie: string): Promise<Response> {
	stubs.push(stubSignedInSession("user-admin"));
	clearRateLimitBuckets();
	return await handshakeApp.handle(
		new Request(`http://localhost${path}`, {
			headers: {
				upgrade: "websocket",
				connection: "upgrade",
				"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
				"sec-websocket-version": "13",
				cookie,
			},
		}),
	);
}

test("an incomplete websocket handshake keeps the JSON error envelope", async () => {
	stubs.push(stubSignedInSession("user-admin"));
	clearRateLimitBuckets();
	const response = await handshakeApp.handle(
		new Request("http://localhost/events/ws", { headers: { upgrade: "websocket", cookie: SESSION_COOKIE } }),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
});

test("the websocket upgrade path consumes the global rate limit, so a handshake flood is throttled", async () => {
	// Production mounts the realtime routes under /v1; the exemption for plain
	// page GETs only applies outside it, so the upgrade path must be counted.
	const globalApp = new Elysia({ prefix: "/v1" }).use(cookieSchemeMiddleware).use(domainErrorsMiddleware).use(eventsRoutes);
	const originalGlobalMax = env.REELVAULT_RATE_LIMIT_GLOBAL_MAX;
	// The stored setting bottoms out at 100; the load-test hatch is the documented way to a small budget.
	env.REELVAULT_RATE_LIMIT_GLOBAL_MAX = 2;
	stubs.push(stubSignedInSession("user-admin"));
	clearRateLimitBuckets();
	const upgrade = () =>
		globalApp.handle(
			new Request("http://localhost/v1/events/ws", {
				headers: {
					upgrade: "websocket",
					connection: "upgrade",
					"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
					"sec-websocket-version": "13",
					cookie: SESSION_COOKIE,
				},
			}),
		);

	try {
		// Two handshakes spend the whole budget; past the guards the adapter answers text 400.
		const first = await upgrade();
		const second = await upgrade();
		const third = await upgrade();

		expect([first.status, second.status]).toEqual([400, 400]);
		expect(third.status).toBe(429);
		expect(await third.json()).toMatchObject({ code: "rate_limit.exceeded" });
	} finally {
		env.REELVAULT_RATE_LIMIT_GLOBAL_MAX = originalGlobalMax;
	}
});

test("a handshake naming a PIN-locked profile without an unlock cookie is refused as locked", async () => {
	const response = await handshake(PIN_QUERY, SESSION_COOKIE);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.profile_locked" });
});

test("a handshake naming a PIN-locked profile with an invalid unlock cookie is refused as locked", async () => {
	const response = await handshake(PIN_QUERY, `${SESSION_COOKIE}; profile_unlock=bogus`);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.profile_locked" });
});

test("a handshake naming a PIN-locked profile with its valid unlock cookie is not refused as locked", async () => {
	const response = await handshake(PIN_QUERY, `${SESSION_COOKIE}; profile_unlock=${validUnlock}`);

	expect(response.status).toBe(400);
	expect(await response.text()).toBe("Expected a websocket connection");
});

test("a handshake with a percent-encoded valid unlock cookie is not refused as locked", async () => {
	const response = await handshake(PIN_QUERY, `${SESSION_COOKIE}; profile_unlock=${validUnlock.replaceAll(".", "%2E")}`);

	expect(response.status).toBe(400);
	expect(await response.text()).toBe("Expected a websocket connection");
});

test("a handshake with a spaced valid unlock cookie is not refused as locked", async () => {
	const response = await handshake(PIN_QUERY, `${SESSION_COOKIE}; profile_unlock = ${validUnlock} `);

	expect(response.status).toBe(400);
	expect(await response.text()).toBe("Expected a websocket connection");
});

test("a handshake with a JSON unlock cookie is refused as locked", async () => {
	const response = await handshake(PIN_QUERY, `${SESSION_COOKIE}; profile_unlock={"x":1}`);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.profile_locked" });
});

test("a handshake with a malformed-escape unlock cookie is refused as locked", async () => {
	const response = await handshake(PIN_QUERY, `${SESSION_COOKIE}; profile_unlock=%ZZ`);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.profile_locked" });
});

test("the first unlock cookie wins on a handshake for a PIN-locked profile", async () => {
	const response = await handshake(PIN_QUERY, `${SESSION_COOKIE}; profile_unlock=bogus; profile_unlock=${validUnlock}`);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.profile_locked" });
});

test("a handshake with a valid unlock cookie and no profile query is not refused as locked", async () => {
	const response = await handshake("/events/ws", `${SESSION_COOKIE}; profile_unlock=${validUnlock}`);

	expect(response.status).toBe(400);
	expect(await response.text()).toBe("Expected a websocket connection");
});

test("a handshake whose profile already resolved ignores an invalid unlock cookie", async () => {
	const response = await handshake(PIN_QUERY, `${SESSION_COOKIE}; current_profile_id=profile-open; profile_unlock=bogus`);

	expect(response.status).toBe(400);
	expect(await response.text()).toBe("Expected a websocket connection");
});

test("a handshake for a locked current profile with no profile query is not refused as locked", async () => {
	const response = await handshake("/events/ws", `${SESSION_COOKIE}; current_profile_id=profile-pin`);

	expect(response.status).toBe(400);
	expect(await response.text()).toBe("Expected a websocket connection");
});

test("a handshake naming an unlocked profile without an unlock cookie is not refused as locked", async () => {
	const response = await handshake(OPEN_QUERY, SESSION_COOKIE);

	expect(response.status).toBe(400);
	expect(await response.text()).toBe("Expected a websocket connection");
});

interface SocketHandlers {
	open?: (ws: unknown) => unknown;
	message?: (ws: unknown, message: unknown) => unknown;
	close?: (ws: unknown) => unknown;
}

function socketHandlers(): Required<SocketHandlers> {
	const route = eventsRoutes.routes.find((candidate) => candidate.method === "WS");
	const hooks = (route as { hooks?: SocketHandlers } | undefined)?.hooks;
	if (!(hooks?.open && hooks.message && hooks.close)) throw new Error("expected the realtime socket route handlers");

	return { open: hooks.open, message: hooks.message, close: hooks.close };
}

function fakeRealtimeSocket(): { ws: unknown; sent: string[]; closes: Array<[number, string]> } {
	const sent: string[] = [];
	const closes: Array<[number, string]> = [];
	const send = (data: string) => {
		sent.push(data);

		return 1;
	};
	const ws = {
		raw: { readyState: 1, send, close: () => undefined },
		data: {
			user: { id: "user-1", role: "user" },
			profile: null,
			profileLocked: false,
			session: null,
			apiKey: null,
			query: {},
		},
		send,
		close: (code: number, reason: string) => {
			closes.push([code, reason]);
		},
	};

	return { ws, sent, closes };
}

test("an async open failure is handled and closes the socket instead of rejecting unhandled", async () => {
	const handlers = socketHandlers();
	const { ws, closes } = fakeRealtimeSocket();
	stubs.push(
		stubMethod(wsProtocol, "onOpen", () => {
			throw new Error("policy lookup failed");
		}),
	);

	await expect(handlers.open(ws)).resolves.toBeUndefined();
	expect(closes).toEqual([[1011, "Internal error"]]);
});

test("an async message failure is handled and closes the socket instead of rejecting unhandled", async () => {
	const handlers = socketHandlers();
	const { ws, closes } = fakeRealtimeSocket();
	stubs.push(stubMethod(wsProtocol, "onMessage", () => Promise.reject(new Error("database unavailable"))));

	await expect(handlers.message(ws, '{"type":"ping"}')).resolves.toBeUndefined();
	expect(closes).toEqual([[1011, "Internal error"]]);
});

test("a frame sent while the admin policy is still being read is answered, not dropped", async () => {
	const handlers = socketHandlers();
	const { ws, sent } = fakeRealtimeSocket();
	const socket = ws as { data: { user: { role: string }; profile: unknown } };
	socket.data.user.role = "admin";
	socket.data.profile = { id: "profile-1" };
	let release!: () => void;
	const policyRead = new Promise<void>((resolve) => {
		release = resolve;
	});
	stubs.push(
		stubMethod(profilesRepository, "findByPrimaryIdCached", async () => {
			await policyRead;

			return undefined;
		}),
	);
	stubs.push(stubMethod(streamingManager, "getSessionAccess", () => ({ mediaFileId: "media-1", profileId: "profile-1" })));

	try {
		const opened = handlers.open(ws);
		// The client sends its first subscribe from the transport's open event,
		// while the open handler is still awaiting the policy read.
		const frame = handlers.message(ws, JSON.stringify({ type: "subscribe_session", sessionId: "play-1" }));
		release();
		await Promise.all([opened, frame]);

		expect(sent.map((message) => JSON.parse(message).type)).toEqual(["session:subscribe:confirmed"]);
	} finally {
		handlers.close(ws);
	}
});
