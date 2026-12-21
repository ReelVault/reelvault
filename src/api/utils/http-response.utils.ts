import { ElysiaCustomStatusResponse } from "elysia";

import { getResponseStatus } from "@/utils/http/http.utils";

/** A body-less 304 answering a conditional GET; the headers repeat the validators the client already holds. */
export function notModifiedResponse(headers: HeadersInit): Response {
	return new Response(null, { status: 304, headers });
}

/** Copies the string-valued entries of a headers record (e.g. Elysia's `set.headers`) into a Headers object. */
export function headersFromRecord(record: Record<string, unknown>): Headers {
	const headers = new Headers();
	for (const key of Object.keys(record)) {
		const value = record[key];
		if (typeof value === "string") headers.set(key, value);
	}

	return headers;
}

/**
 * Adds the fields a rebuilt Response must vary on to the Vary value the
 * middleware chain already set (CORS writes `Origin`). A Response returned
 * from a hook replaces the headers Elysia collected, so one that hard-codes
 * `Accept-Encoding` would drop `Origin` and let a shared cache replay the
 * response with the wrong `Access-Control-Allow-Origin`.
 */
/**
 * Merged Vary values. The same few field sets repeat on every response (CORS
 * seeds `Origin`, then the cache and ETag layers each merge their own fields),
 * and the merge is a pure function of its two inputs, so a bounded memo turns
 * the repeated split/Set/join into one lookup.
 */
const MERGED_VARY_CACHE_LIMIT = 32;
const mergedVaryCache = new Map<string, string>();

export function mergeVary(existing: unknown, required: string): string {
	if (existing === undefined || existing === null || existing === "") return required;
	if (existing === required) return existing;
	if (typeof existing !== "string") return required;

	const cacheKey = `${existing}\u0000${required}`;
	const cached = mergedVaryCache.get(cacheKey);
	if (cached !== undefined) return cached;

	const fields: string[] = [];
	const seen = new Set<string>();

	for (const source of [existing, required]) {
		for (const part of source.split(",")) {
			const field = part.trim();
			if (!field) continue;

			const key = field.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			fields.push(field);
		}
	}

	const merged = fields.join(", ");
	if (mergedVaryCache.size >= MERGED_VARY_CACHE_LIMIT) mergedVaryCache.clear();
	mergedVaryCache.set(cacheKey, merged);

	return merged;
}

/** A route's result with Elysia's status wrapper removed: the code it will be sent with and the body it carries. */
interface RouteResponse {
	status: number;
	body: unknown;
}

/**
 * A `status(code, body)` result reaches mapResponse/afterHandle as an
 * `ElysiaCustomStatusResponse`; `set.status` still holds the default because
 * Elysia applies the code after those hooks. Read the code and body from the
 * wrapper instead of serializing it as a regular object.
 */
export function unwrapRouteResponse(responseValue: unknown, set: { status?: number | string }): RouteResponse {
	if (responseValue instanceof ElysiaCustomStatusResponse) {
		const code: unknown = responseValue.code;

		return {
			status: typeof code === "number" ? code : getResponseStatus(set),
			body: responseValue.response,
		};
	}

	if (responseValue instanceof Response) return { status: responseValue.status, body: responseValue };

	return { status: getResponseStatus(set), body: responseValue };
}
