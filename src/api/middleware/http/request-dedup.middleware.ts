import { hash as bunHash } from "bun";
import { Elysia, ElysiaCustomStatusResponse } from "elysia";

import { serializedBodyCache } from "@/api/middleware/cache/serialized-body.cache";
import { headersFromRecord } from "@/api/utils/http-response.utils";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { normalizeAcceptEncoding } from "@/utils/http/compression.utils";
import { isSecureRequest } from "@/utils/http/cookie-scheme.utils";
import { requestIdentityKey } from "@/utils/http/http.utils";
import { isRecord } from "@/utils/types/type.utils";

import { responseStatus } from "./request-logger.middleware";

// Benchmark honesty escape hatch: with dedup disabled every request does its
// own work instead of joining an identical in-flight response.
const dedupDisabledByEnv = env.REELVAULT_BENCH_DISABLE_DEDUP === "true";

/** NUL never appears in a URL or an HTTP header, so it is safe as a key separator. */
const KEY_SEPARATOR = "\u0000";

/** Per-request headers a follower must never inherit from the leader. */
const PER_REQUEST_HEADERS = ["x-request-id", "set-cookie"] as const;

/**
 * Headers that select a different representation, or a body-less 304, for the
 * same URL and identity. A follower must never join a leader that negotiated
 * another encoding or carried a validator/range the follower did not send.
 */
export function representationKey(request: Request): string {
	const { headers } = request;

	return `${normalizeAcceptEncoding(headers.get("accept-encoding"))}${KEY_SEPARATOR}${headers.get("if-none-match") ?? ""}${KEY_SEPARATOR}${headers.get("if-modified-since") ?? ""}${KEY_SEPARATOR}${headers.get("range") ?? ""}${KEY_SEPARATOR}${headers.get("if-range") ?? ""}${KEY_SEPARATOR}${headers.get("origin") ?? ""}`;
}

interface DedupWaiter {
	resolve: (response: Response) => void;
	reject: (reason?: unknown) => void;
}

interface InflightEntry {
	readonly key: string;
	/** Set by the leader once the handler produced a value (or threw). */
	settled: boolean;
	/** When the leader registered; a leader that never settles is swept after a few wait windows. */
	createdAt: number;
	responseValue?: unknown;
	status: number;
	/** Leader's `set.headers` captured at settle, replayed to followers. */
	headers?: Headers | undefined;
	error?: unknown;
	/** Memoized shared Response — built once, on the first follower claim. */
	response?: Response | undefined;
	waiters: DedupWaiter[];
}

const inflight = new Map<string, InflightEntry>();
/** Which entry (if any) each request created as leader — identity survives key reuse. */
const leaderEntries = new WeakMap<object, InflightEntry>();

/** Release a leader's slot and pass its failure to every waiter. */
function failEntry(entry: InflightEntry, error: unknown): void {
	inflight.delete(entry.key);
	const waiters = entry.waiters;
	entry.waiters = [];
	entry.settled = true;
	entry.error = error;
	for (const waiter of waiters) waiter.reject(error);
}

/**
 * A leader whose request was aborted without running `mapResponse`/`onError`
 * would otherwise stay in `inflight` forever and permanently consume a slot.
 * Sweeping only when the cap is reached keeps the common path allocation-free.
 */
function evictEntry(entry: InflightEntry): void {
	failEntry(entry, new Error("Dedup leader expired"));
}

/** A leader older than two wait windows is abandoned: its key stops blocking new requests. */
function isStale(entry: InflightEntry, now: number): boolean {
	return entry.settled || now - entry.createdAt > serverConfig.requestDedup.waitTimeoutMs * 2;
}

function sweepStaleEntries(): void {
	const now = Date.now();
	for (const entry of inflight.values()) {
		if (!isStale(entry, now)) continue;

		evictEntry(entry);
	}
}

/**
 * A shared error response keeps the leader's request id in its body. The
 * follower's own id must appear there instead, or support has an id that does
 * not match the follower's access/error log line.
 */
async function withFollowerRequestId(response: Response, requestId: string | undefined): Promise<Response> {
	if (!requestId || response.status < 400) return response;
	if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("json")) return response;

	let payload: unknown;
	try {
		payload = JSON.parse(await response.clone().text());
	} catch {
		return response;
	}
	if (!isRecord(payload) || typeof payload.requestId !== "string" || payload.requestId === requestId) return response;

	const headers = new Headers(response.headers);
	headers.delete("content-length");

	return new Response(JSON.stringify({ ...payload, requestId }), {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

/** Undefined means the leader disappeared: the caller must run its own handler. */
async function waitForLeader(entry: InflightEntry, requestId: string | undefined): Promise<Response | undefined> {
	try {
		const response = await new Promise<Response>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Dedup wait timeout")), serverConfig.requestDedup.waitTimeoutMs);
			timer.unref();
			if (entry.settled) {
				clearTimeout(timer);
				if (entry.error === undefined) {
					resolve(buildSharedResponse(entry).clone());
				} else {
					reject(entry.error);
				}

				return;
			}

			entry.waiters.push({
				resolve: (resolved) => {
					clearTimeout(timer);
					resolve(resolved);
				},
				reject: (failed) => {
					clearTimeout(timer);
					reject(failed);
				},
			});
		});

		return await withFollowerRequestId(response, requestId);
	} catch {
		// The leader did not settle within the wait window: stop following it so the
		// next identical request is not blocked by the same dead entry.
		if (inflight.get(entry.key) === entry) inflight.delete(entry.key);

		return undefined;
	}
}

/** Leader headers plus the rebuilt body's content type, unless the leader set one. */
function sharedHeaders(entry: InflightEntry, contentType: string): Headers {
	const headers = new Headers(entry.headers);
	if (!headers.has("content-type")) headers.set("content-type", contentType);

	return headers;
}

function buildSharedResponse(entry: InflightEntry): Response {
	if (entry.response) return entry.response;

	const value = entry.responseValue;
	if (value instanceof Response) {
		// Build a follower copy instead of mutating the leader's live Response:
		// overlay the leader's captured `set.headers` (Cache-Control, ETag,
		// Vary, …) Elysia would apply to the leader itself, then drop the
		// per-request headers the leader Response itself carries — a follower
		// must never receive the leader's request id or cookies. The clone is
		// taken synchronously at settle so the leader's body stream stays
		// untouched for Elysia to finalize.
		const headers = new Headers(value.headers);
		if (entry.headers) {
			for (const [name, headerValue] of entry.headers) headers.set(name, headerValue);
		}
		for (const name of PER_REQUEST_HEADERS) headers.delete(name);
		entry.response = new Response(value.clone().body, { status: value.status, statusText: value.statusText, headers });
	} else if (typeof value === "string") {
		entry.response = new Response(value, {
			status: entry.status,
			headers: sharedHeaders(entry, "text/plain; charset=utf-8"),
		});
	} else {
		// Reuse the serialization shared with response-cache/compression so the
		// body is stringified at most once per request across all three.
		const cachedBody = value !== null && typeof value === "object" ? serializedBodyCache.get(value) : undefined;
		const body = cachedBody ?? JSON.stringify(value);
		entry.response = new Response(body, {
			status: entry.status,
			headers: sharedHeaders(entry, "application/json"),
		});
	}

	return entry.response;
}

/**
 * Copies the leader's `set.headers` at settle. Per-request fields are dropped:
 * the follower keeps its own request id, and a leader's `set-cookie` must
 * never be replayed to another request.
 */
function captureLeaderHeaders(setHeaders: Record<string, unknown>): Headers {
	const headers = headersFromRecord(setHeaders);
	for (const name of PER_REQUEST_HEADERS) headers.delete(name);

	return headers;
}

function settleEntry(entry: InflightEntry): void {
	entry.settled = true;
	if (entry.waiters.length === 0) return;

	const response = buildSharedResponse(entry);
	const waiters = entry.waiters;
	entry.waiters = [];
	for (const waiter of waiters) {
		// Clone synchronously at settle: Elysia finalizes the leader's response
		// right after this hook, which disturbs a streamed body — a clone taken
		// in a later microtask can then fail with "Body already used".
		try {
			waiter.resolve(response.clone());
		} catch (error) {
			waiter.reject(error);
		}
	}
}

/**
 * Request Deduplication Middleware.
 * Shares in-flight GET/HEAD responses between concurrent requests with the same key.
 *
 * Usage (macro, opt-in per route):
 *   .get("/catalog", handler, { deduplicate: {} })
 *
 * Key = method + pathname + search + credential (authorization header, session
 * cookie, profile header, API key) + representation headers (accept-encoding,
 * if-none-match, if-modified-since, range, if-range, origin — CORS echoes the
 * origin per request).
 * Only applies to GET/HEAD requests.
 * Followers clone a shared Response that is materialized lazily — a leader with
 * zero followers never stringifies the body a second time.
 */
export const requestDedupMiddleware = new Elysia({ name: "RequestDedup" })
	.macro({
		deduplicate: () => ({
			beforeHandle(context: { request: Request; requestId?: string | undefined }): Promise<Response | undefined> | undefined {
				if (dedupDisabledByEnv || !serverConfig.requestDedup.enabled) return undefined;

				if (!(context.request.method === "GET" || context.request.method === "HEAD")) return undefined;

				if (inflight.size >= serverConfig.requestDedup.maxConcurrent) {
					sweepStaleEntries();
					if (inflight.size >= serverConfig.requestDedup.maxConcurrent) return undefined;
				}

				// GET and HEAD share a route but not a response contract — keep them apart.
				// Scheme is part of the key: a secure leader may set HSTS, which must
				// never be replayed to a follower that arrived over plain HTTP.
				const scheme = isSecureRequest(context.request) ? "secure" : "plain";
				const composed = `${requestIdentityKey(context.request, { includeMethod: true })}${KEY_SEPARATOR}${scheme}${KEY_SEPARATOR}${representationKey(context.request)}`;
				// Raw keys win the A/B benchmark at realistic lengths and make
				// collisions impossible; oversized keys hash instead so a bounded
				// in-flight map can't be amplified into a memory sink.
				const key = composed.length > serverConfig.requestDedup.rawKeyMaxLength ? bunHash(composed).toString(16) : composed;

				const existing = inflight.get(key);
				// Followers must not depend on the leader's cleanup running: cap the
				// wait and execute normally when the leader disappears (or is stuck).
				if (existing && !isStale(existing, Date.now())) return waitForLeader(existing, context.requestId);

				if (existing) evictEntry(existing);
				const entry: InflightEntry = { key, settled: false, createdAt: Date.now(), status: 200, waiters: [] };
				inflight.set(key, entry);
				leaderEntries.set(context, entry);

				return undefined;
			},
		}),
	})
	.mapResponse({ as: "global" }, (context) => {
		// Identity, not just the key: a leader whose entry was evicted while it was
		// still running must never resolve the *next* leader's entry.
		const { responseValue, set } = context;
		const entry = leaderEntries.get(context);
		if (!entry || inflight.get(entry.key) !== entry) return;

		inflight.delete(entry.key);
		// A status(code, body) result carries its code and body; followers need both, not the wrapper.
		entry.responseValue = responseValue instanceof ElysiaCustomStatusResponse ? responseValue.response : responseValue;
		entry.status = responseStatus(responseValue, set);
		entry.headers = captureLeaderHeaders(set.headers);
		settleEntry(entry);
	})
	// A request that ends through the error path never reaches mapResponse above.
	// Without this hook its entry stays in `inflight` forever and every later
	// identical request waits out the full wait timeout on a dead leader.
	.onAfterResponse({ as: "global" }, (context) => {
		const entry = leaderEntries.get(context);
		if (!entry || inflight.get(entry.key) !== entry) return;

		failEntry(entry, new Error("Dedup leader ended without a response"));
	})
	.as("global");
