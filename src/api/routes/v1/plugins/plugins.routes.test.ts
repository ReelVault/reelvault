import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { createWebhookVerifier, type WebhookVerificationResult } from "@reelvault/sdk/plugin";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { sessionResolver } from "@/services/auth/sessions/session-resolver.service";
import {
	type PluginRouteDispatchInput,
	type PluginRouteDispatchResult,
	pluginRouteDispatchService,
} from "@/services/plugins/plugin-route-dispatch.service";

import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { extRoutes, pluginsRoutes } from "./plugins.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(pluginsRoutes).use(extRoutes);
const SESSION_COOKIE = "better-auth.session_token=user-token";
const stubs: Array<{ restore(): void }> = [];

let activeProfile: { id: string; name: string } | null;

beforeEach(() => {
	clearRateLimitBuckets();
	activeProfile = null;
	stubs.push(
		stubMethod(sessionResolver, "fromSessionCookie", () =>
			Promise.resolve({ user: { id: "user-1", role: "admin", name: "Admin" }, session: null, profile: activeProfile }),
		),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

afterAll(() => clearRateLimitBuckets());

async function signedRequest(path: string, init: RequestInit = {}): Promise<Response> {
	const headers = new Headers(init.headers);
	headers.set("cookie", SESSION_COOKIE);
	if (!headers.has("origin")) headers.set("origin", "http://localhost");

	return await app.handle(new Request(`http://localhost${path}`, { ...init, headers }));
}

function stubDispatch(
	result: PluginRouteDispatchResult | ((input: PluginRouteDispatchInput) => PluginRouteDispatchResult | Promise<PluginRouteDispatchResult>),
): void {
	stubs.push(
		stubMethod(pluginRouteDispatchService, "dispatch", async (input: PluginRouteDispatchInput) => {
			if (typeof result !== "function" && result.type !== "success") return result;
			const payload = input.readBody ? await input.readBody() : { body: input.body, rawBody: input.rawBody };

			return typeof result === "function" ? await result({ ...input, ...payload }) : result;
		}),
	);
}

test("keeps the plugin status list authenticated", async () => {
	const response = await app.handle(new Request("http://localhost/plugins"));

	expect(response.status).toBe(401);
});

test("lets anonymous callers reach dispatch so the service can refuse user routes", async () => {
	stubDispatch({ type: "forbidden", message: "Authentication required" });

	const response = await app.handle(new Request("http://localhost/ext/org.example.menu/items"));
	const payload = (await response.json()) as { statusCode: number; code: string };

	expect(response.status).toBe(403);
	expect(payload).toMatchObject({ statusCode: 403, code: "plugin.route_forbidden" });
});

test("a public route receives exact bytes that a signature verifier accepts", async () => {
	const body = '{"event":"media.file.ready"}';
	const secret = "webhook-secret";
	const timestamp = Math.floor(Date.now() / 1000);
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const signature = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`)))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	const verifier = createWebhookVerifier({ secret });
	stubDispatch(async (input) => ({
		type: "success",
		status: 200,
		body: {
			valid: await verifier.verify({
				headers: {
					"x-webhook-timestamp": String(timestamp),
					"x-webhook-signature": `sha256=${signature}`,
				},
				body: input.rawBody ?? new Uint8Array(),
			}),
		},
	}));

	const response = await app.handle(
		new Request("http://localhost/ext/org.example.menu/hook", {
			method: "POST",
			headers: { "content-type": "application/octet-stream" },
			body,
		}),
	);
	const payload = (await response.json()) as { valid: WebhookVerificationResult };

	expect(response.status).toBe(200);
	expect(payload).toEqual({ valid: { ok: true, timestamp } });
});

test("forwards safe plugin headers and drops hop-by-hop ones", async () => {
	stubDispatch({
		type: "success",
		status: 200,
		body: { ok: true },
		headers: { "set-cookie": "session=leak", upgrade: "websocket", "x-plugin-version": "2.1" },
	});

	const response = await signedRequest("/ext/org.example.menu/items");

	expect(response.status).toBe(200);
	expect(response.headers.get("set-cookie")).toBeNull();
	expect(response.headers.get("upgrade")).toBeNull();
	expect(response.headers.get("x-plugin-version")).toBe("2.1");
});

test("maps a forbidden plugin route to the forbidden API envelope", async () => {
	stubDispatch({ type: "forbidden", message: "not allowed" });

	const response = await signedRequest("/ext/org.example.menu/items");
	const payload = (await response.json()) as { statusCode: number; code: string };

	expect(response.status).toBe(403);
	expect(payload).toMatchObject({ statusCode: 403, code: "plugin.route_forbidden" });
});

test("maps an invalid plugin request to the validation API envelope with its part", async () => {
	stubDispatch({ type: "invalid_request", message: "bad body", params: { part: "body" } });

	const response = await signedRequest("/ext/org.example.menu/items", { method: "POST" });
	const payload = (await response.json()) as { statusCode: number; code: string; params?: { part?: string } };

	expect(response.status).toBe(400);
	expect(payload).toMatchObject({ statusCode: 400, code: "plugin.route_request_invalid", params: { part: "body" } });
});

test("delivers an application/json body to the plugin as a parsed value", async () => {
	stubDispatch((input: PluginRouteDispatchInput) => ({ type: "success" as const, status: 200, body: input.body ?? null }));

	const response = await signedRequest("/ext/org.example.menu/items", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ count: 7 }),
	});

	expect(await response.json()).toEqual({ count: 7 });
});

test("delivers an application/json body parsed once together with its exact raw bytes", async () => {
	// Catches two mutations: "skip the JSON parse of the raw bytes" (the plugin would get
	// undefined) and "drop the raw bytes for a JSON body" (a webhook verifier would lose the
	// signed text). The body is read after auth, so there is no pre-parsed Elysia value to trust.
	const rawText = JSON.stringify({ count: 7 });
	let received: { body: unknown; rawBody: string | undefined } | undefined;
	stubDispatch((input: PluginRouteDispatchInput) => {
		received = {
			body: input.body,
			rawBody: input.rawBody === undefined ? undefined : new TextDecoder().decode(input.rawBody),
		};

		return { type: "success" as const, status: 200, body: null };
	});

	await signedRequest("/ext/org.example.menu/items", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: rawText,
	});

	expect(received).toEqual({ body: { count: 7 }, rawBody: rawText });
});

test("parses a JSON body sent on a GET, which Elysia's parser never read", async () => {
	// Catches the mutation "drop the raw-byte path": the handler is the only body reader
	// now, so a GET body must still arrive as the JSON parsed from the bytes.
	let received: unknown;
	stubDispatch((input: PluginRouteDispatchInput) => {
		received = input.body;
		return { type: "success" as const, status: 200, body: null };
	});

	await signedRequest("/ext/org.example.menu/items", {
		method: "GET",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ count: 7 }),
	});

	expect(received).toEqual({ count: 7 });
});

test("keeps the raw-byte JSON parse for a content type that only mentions JSON", async () => {
	// Catches the mutation "only parse when the content type starts with application/json":
	// Elysia used to parse text/plain as text, so a type that merely mentions JSON must still
	// be read as JSON by the handler.
	let received: unknown;
	stubDispatch((input: PluginRouteDispatchInput) => {
		received = input.body;
		return { type: "success" as const, status: 200, body: null };
	});

	await signedRequest("/ext/org.example.menu/items", {
		method: "POST",
		headers: { "content-type": "text/plain; application/json" },
		body: JSON.stringify({ count: 7 }),
	});

	expect(received).toEqual({ count: 7 });
});

test("rejects a malformed JSON body instead of handing the plugin undefined", async () => {
	let dispatched = false;
	stubDispatch(() => {
		dispatched = true;
		return { type: "success" as const, status: 200, body: null };
	});

	const response = await signedRequest("/ext/org.example.menu/items", {
		method: "POST",
		headers: { "content-type": "text/plain; application/json" },
		body: '{"count":',
	});
	const payload = (await response.json()) as { statusCode: number; code: string };

	expect(response.status).toBe(400);
	expect(payload).toMatchObject({ statusCode: 400, code: "validation.invalid_request" });
	expect(dispatched).toBe(false);
});

test("refuses an over-budget request without waiting for its body", async () => {
	// The body is read in the handler, after the route budget: a refused request must
	// not wait on the stream. A pre-auth read (the old onRequest hook) would hang here.
	stubDispatch(() => ({ type: "success" as const, status: 200, body: null }));
	for (let index = 0; index < 300; index += 1) await signedRequest("/ext/org.example.menu/items", { method: "POST" });

	const stalled = new ReadableStream({
		pull: () =>
			new Promise<void>(() => {
				// Never settles: the request must be refused without waiting for this body.
			}),
	});
	const headers = new Headers({ cookie: SESSION_COOKIE, origin: "http://localhost", "content-type": "application/json" });
	const answered = await Promise.race([
		app.handle(new Request("http://localhost/ext/org.example.menu/items", { method: "POST", headers, body: stalled })),
		Bun.sleep(1_000).then(() => "timeout" as const),
	]);

	expect(answered).not.toBe("timeout");
	if (answered === "timeout") return;
	expect(answered.status).toBe(429);
});

test("a refused plugin route does not wait for or read the request body", async () => {
	// The route hands body reading to the dispatcher, so a stub that refuses immediately
	// answers while the client stream never settles.
	stubDispatch({ type: "forbidden", message: "not allowed" });
	const stalled = new ReadableStream({
		pull: () =>
			new Promise<void>(() => {
				// Never settles: the refused request must answer without reading the body.
			}),
	});
	const headers = new Headers({ cookie: SESSION_COOKIE, origin: "http://localhost", "content-type": "application/json" });
	const answered = await Promise.race([
		app.handle(new Request("http://localhost/ext/org.example.menu/items", { method: "POST", headers, body: stalled })),
		Bun.sleep(1_000).then(() => "timeout" as const),
	]);

	expect(answered).not.toBe("timeout");
	if (answered === "timeout") return;
	expect(answered.status).toBe(403);
});

test("does not interpret a body without a JSON content type as JSON", async () => {
	stubDispatch((input: PluginRouteDispatchInput) => ({ type: "success" as const, status: 200, body: input.body ?? null }));

	const response = await signedRequest("/ext/org.example.menu/items", {
		method: "POST",
		body: '{"count":7}',
	});

	expect(await response.text()).toBe("");
});

test("passes the active profile id to the plugin user context", async () => {
	activeProfile = { id: "profile-7", name: "Kids" };
	stubDispatch((input: PluginRouteDispatchInput) => ({ type: "success" as const, status: 200, body: input.user.profileId ?? null }));

	const response = await signedRequest("/ext/org.example.menu/items");

	expect(await response.text()).toBe("profile-7");
});

test("passes the caller and active profile display names to the plugin user context", async () => {
	activeProfile = { id: "profile-7", name: "Kids" };
	stubDispatch((input: PluginRouteDispatchInput) => ({
		type: "success" as const,
		status: 200,
		body: { name: input.user.name ?? null, profileName: input.user.profileName ?? null },
	}));

	const response = await signedRequest("/ext/org.example.menu/items");

	expect(await response.json()).toEqual({ name: "Admin", profileName: "Kids" });
});

test("replaces a client-supplied forwarding chain with the attested client address", async () => {
	let received: PluginRouteDispatchInput | undefined;
	stubDispatch((input) => {
		received = input;
		return { type: "success" as const, status: 200, body: null };
	});

	await signedRequest("/ext/org.example.menu/items", {
		headers: { "x-forwarded-for": "127.0.0.1", "x-reelvault-client-ip": "203.0.113.9" },
	});

	expect(received?.headers?.["x-forwarded-for"]).toBe("203.0.113.9");
});

test("drops the forwarding chain when no client address was attested", async () => {
	let received: PluginRouteDispatchInput | undefined;
	stubDispatch((input) => {
		received = input;
		return { type: "success" as const, status: 200, body: null };
	});

	await signedRequest("/ext/org.example.menu/items", { headers: { "x-forwarded-for": "127.0.0.1" } });

	expect(received?.headers?.["x-forwarded-for"]).toBeUndefined();
});

test("gives each plugin its own rate-limit bucket", async () => {
	stubDispatch((input: PluginRouteDispatchInput) => ({ type: "success" as const, status: 200, body: input.pluginId }));

	const first = await signedRequest("/ext/plugin-a/items");
	const limit = Number(first.headers.get("X-RateLimit-Limit"));
	for (let request = 1; request < limit; request++) await signedRequest("/ext/plugin-a/items");

	const exhausted = await signedRequest("/ext/plugin-a/items");
	expect(exhausted.status).toBe(429);

	const otherPlugin = await signedRequest("/ext/plugin-b/items");
	expect(otherPlugin.status).toBe(200);
	expect(await otherPlugin.text()).toBe("plugin-b");
});

test("streams plugin responses in order with their content type and without forbidden headers", async () => {
	const encoder = new TextEncoder();
	stubDispatch({
		type: "success",
		status: 201,
		headers: { "content-type": "text/event-stream", "set-cookie": "session=leak", "x-plugin-version": "2.1" },
		body: undefined,
		stream: (async function* () {
			for (const event of ["data: one\n\n", "data: two\n\n"]) yield await Promise.resolve(encoder.encode(event));
		})(),
	});

	const response = await signedRequest("/ext/org.example.menu/stream");
	const reader = response.body?.getReader();
	if (!reader) throw new Error("The response has no stream");
	const decoder = new TextDecoder();

	expect(response.status).toBe(201);
	expect(response.headers.get("content-type")).toBe("text/event-stream");
	expect(response.headers.get("set-cookie")).toBeNull();
	expect(response.headers.get("x-plugin-version")).toBe("2.1");
	expect(decoder.decode((await reader.read()).value)).toBe("data: one\n\n");
	expect(decoder.decode((await reader.read()).value)).toBe("data: two\n\n");
	expect((await reader.read()).done).toBe(true);
});

test("refuses a plugin request body above the route byte cap", async () => {
	stubDispatch({ type: "success", status: 200, body: null });
	const response = await signedRequest("/ext/org.example.menu/items", {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		body: "x".repeat(1024 * 1024 + 1),
	});
	const payload = (await response.json()) as { statusCode: number; code: string };

	expect(response.status).toBe(400);
	expect(payload).toMatchObject({ statusCode: 400, code: "plugin.route_body_too_large" });
});

test("dispatches the exact bytes of a body with a declared length", async () => {
	stubDispatch((input: PluginRouteDispatchInput) => ({
		type: "success" as const,
		status: 200,
		body: {
			bytes: new TextDecoder().decode(input.rawBody ?? new Uint8Array()),
			length: input.rawBody?.byteLength ?? null,
		},
	}));

	const response = await signedRequest("/ext/org.example.menu/hook", {
		method: "POST",
		headers: { "content-type": "application/octet-stream", "content-length": "11" },
		body: '{"count":7}',
	});

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ bytes: '{"count":7}', length: 11 });
});

test("dispatches a declared-length body exactly at the route byte cap", async () => {
	stubDispatch((input: PluginRouteDispatchInput) => ({
		type: "success" as const,
		status: 200,
		body: { length: input.rawBody?.byteLength ?? null },
	}));

	const response = await signedRequest("/ext/org.example.menu/hook", {
		method: "POST",
		headers: { "content-type": "application/octet-stream", "content-length": "1048576" },
		body: "x".repeat(1024 * 1024),
	});

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ length: 1048576 });
});

test("refuses a declared-length body above the route byte cap", async () => {
	stubDispatch({ type: "success", status: 200, body: null });
	const response = await signedRequest("/ext/org.example.menu/hook", {
		method: "POST",
		headers: { "content-type": "application/octet-stream", "content-length": "1048577" },
		body: "x".repeat(1024 * 1024 + 1),
	});
	const payload = (await response.json()) as { statusCode: number; code: string; params?: { maxBytes?: number } };

	expect(response.status).toBe(400);
	expect(payload).toMatchObject({ statusCode: 400, code: "plugin.route_body_too_large", params: { maxBytes: 1048576 } });
});

test("refuses a body larger than the cap even when its declared length fits", async () => {
	stubDispatch({ type: "success", status: 200, body: null });
	const response = await signedRequest("/ext/org.example.menu/hook", {
		method: "POST",
		headers: { "content-type": "application/octet-stream", "content-length": "5" },
		body: "x".repeat(1024 * 1024 + 1),
	});
	const payload = (await response.json()) as { statusCode: number; code: string; params?: { maxBytes?: number } };

	expect(response.status).toBe(400);
	expect(payload).toMatchObject({ statusCode: 400, code: "plugin.route_body_too_large", params: { maxBytes: 1048576 } });
});

function chunkedRequest(chunks: string[]): RequestInit & { duplex: "half" } {
	const encoder = new TextEncoder();
	let index = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			const chunk: string | undefined = chunks[index++];
			if (chunk === undefined) {
				controller.close();
				return;
			}
			controller.enqueue(encoder.encode(chunk));
		},
	});

	return {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		body,
		duplex: "half",
	};
}

test("dispatches the exact bytes of an undeclared-length body delivered in chunks", async () => {
	stubDispatch((input: PluginRouteDispatchInput) => ({
		type: "success" as const,
		status: 200,
		body: new TextDecoder().decode(input.rawBody ?? new Uint8Array()),
	}));

	const response = await signedRequest("/ext/org.example.menu/hook", chunkedRequest(["ab", "cd", "ef"]));

	expect(response.status).toBe(200);
	expect(await response.text()).toBe("abcdef");
});

test("refuses an undeclared-length body delivered in chunks above the route byte cap", async () => {
	stubDispatch({ type: "success", status: 200, body: null });
	const halfMiB = "x".repeat(512 * 1024);
	const response = await signedRequest("/ext/org.example.menu/hook", chunkedRequest([halfMiB, halfMiB, halfMiB]));
	const payload = (await response.json()) as { statusCode: number; code: string; params?: { maxBytes?: number } };

	expect(response.status).toBe(400);
	expect(payload).toMatchObject({ statusCode: 400, code: "plugin.route_body_too_large", params: { maxBytes: 1048576 } });
});

test("dispatches no body for an empty declared-length request", async () => {
	stubDispatch((input: PluginRouteDispatchInput) => ({
		type: "success" as const,
		status: 200,
		body: input.rawBody === undefined ? "absent" : "present",
	}));

	const response = await signedRequest("/ext/org.example.menu/hook", {
		method: "POST",
		headers: { "content-type": "application/octet-stream", "content-length": "0" },
		body: "",
	});

	expect(response.status).toBe(200);
	expect(await response.text()).toBe("absent");
});

test("a multi-megabyte upload to an unrelated route is read in full over a real connection", async () => {
	const server = new Elysia()
		.use(pluginsRoutes)
		.use(extRoutes)
		.post("/v1/some-upload", ({ body }) => ({ received: String((body as string).length) }), { parse: "text" })
		.listen({ port: 0, hostname: "127.0.0.1" });

	try {
		const response = await fetch(`http://127.0.0.1:${server.server?.port}/v1/some-upload`, {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: "x".repeat(3 * 1024 * 1024),
			signal: AbortSignal.timeout(5_000),
		});

		expect(await response.json()).toEqual({ received: "3145728" });
	} finally {
		await server.stop(true);
	}
});
