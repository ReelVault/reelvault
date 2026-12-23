import Elysia from "elysia";

import { markCompatSessionReuse } from "@/api/middleware/auth/auth.middleware";
import { markCompatRateLimitReuse } from "@/api/middleware/http/rate-limit.middleware";

import type { LegacyResponseSet, LegacyRouteOptions } from "./api-1-6-route.types";
import { API_1_6_REWRITES } from "./api-1-6-routes.definitions";
import { OuterBodyRequiredError } from "./api-1-6.errors";
import {
	type Composed,
	DEPRECATION_HEADER,
	type Dispatch,
	type LazyRequestParts,
	lazyRequestParts,
	NO_BYTES,
	reportUse,
	type Rewrite,
	type Target,
	targetRequest,
	withDeprecation,
} from "./api-1-6.utils";

interface OuterParts {
	source: LazyRequestParts;
	bytes: ArrayBuffer;
} /**
 * The caller's parts and bytes for a composed run (a simple rewrite builds its target byte-less first,
 * in `rewriteTarget`). A GET run never reads the caller's body, and a run that reads the body from the
 * request itself (the artwork upload's formData) must not have it read first — Bun throws on a second
 * body read — so those skip the outer read and build parts without bytes. Every other run keeps the
 * eager read its body access needs, since a run cannot be built twice.
 */
async function outerParts(rewrite: Rewrite | Composed, request: Request, params: Record<string, string>): Promise<OuterParts> {
	const cookie = () => request.headers.get("cookie") ?? "";
	const skipOuterBody = rewrite.method === "GET" || ("run" in rewrite && rewrite.readsBodyFromRequest === true);
	let bytes = NO_BYTES;
	if (!skipOuterBody) bytes = await request.arrayBuffer();

	return { source: lazyRequestParts(params, request.url, cookie, skipOuterBody ? undefined : bytes), bytes };
}

/**
 * The response cache stores plain bodies only, and a compat handler always answers with a
 * Response: a cached route hands its 200 JSON answer back as a value so the macro can store
 * it, keeping the deprecation marker on the response headers.
 */
async function cacheableAnswer(answer: Response, route: LegacyRouteOptions | undefined, set: LegacyResponseSet): Promise<unknown> {
	if (route?.cache === undefined || answer.status !== 200) return answer;
	if (!answer.headers.get("content-type")?.includes("application/json")) return answer;
	const deprecation = answer.headers.get(DEPRECATION_HEADER);
	if (deprecation !== null) set.headers[DEPRECATION_HEADER] = deprecation;
	const body: unknown = await answer.json();

	return body;
}

interface RewriteTarget {
	target: Target;
	outer: OuterParts;
	/**
	 * What the inner request forwards: the caller's body stream for a raw upload whose body was never
	 * read (the inner parser pulls the same bytes, so the body is never held in memory twice), and the
	 * buffered bytes in every other case.
	 */
	upload: ArrayBuffer | ReadableStream<Uint8Array>;
}

/**
 * The target of one rewrite, built from byte-less parts first so a target that never reads the caller's
 * body — a raw upload above all — never pays to buffer it; a target that does read it (a transform, or a
 * passthrough target that forwards the caller's bytes as sent) rebuilds once with the bytes loaded (a
 * `to` is pure target construction, so building it twice changes nothing). A raw target then forwards
 * the caller's body stream itself, unless the bytes were already loaded to build it or a reply mapper
 * could still read them after the inner dispatch consumed the stream.
 */
async function rewriteTarget(rewrite: Rewrite, request: Request, params: Record<string, string>): Promise<RewriteTarget> {
	const cookie = () => request.headers.get("cookie") ?? "";
	let outer: OuterParts = { source: lazyRequestParts(params, request.url, cookie), bytes: NO_BYTES };
	let target: Target;
	try {
		target = rewrite.to(outer.source.parts);
	} catch (error) {
		if (!(error instanceof OuterBodyRequiredError)) throw error;
		const bytes = await request.arrayBuffer();
		outer = { source: lazyRequestParts(params, request.url, cookie, bytes), bytes };
		target = rewrite.to(outer.source.parts);
	}
	if (target.passthrough === true && outer.bytes === NO_BYTES) {
		const bytes = await request.arrayBuffer();
		outer = { source: lazyRequestParts(params, request.url, cookie, bytes), bytes };
	}
	let upload: ArrayBuffer | ReadableStream<Uint8Array> = outer.bytes;
	if (target.raw === true && outer.bytes === NO_BYTES && rewrite.reply === undefined) {
		upload = request.body ?? NO_BYTES;
	}

	return { target, outer, upload };
}

/**
 * The legacy routes, hidden from the contract. `dispatch` is the 1.7 API router; it is passed in so the legacy
 * routes sit beside it on the root app and never enter the route table the SDK contract is checked against.
 */
export function createLegacyApiRoutes(dispatch: Dispatch): Elysia<"/v1"> {
	const app = new Elysia({ name: "LegacyApi1_6", prefix: "/v1" })
		// A cached legacy answer is rebuilt from its stored body, so the deprecation marker is
		// re-applied to whatever response leaves the route instead of riding on the body.
		.onAfterHandle(({ responseValue }) => {
			if (responseValue instanceof Response) responseValue.headers.set(DEPRECATION_HEADER, "true");
		});
	const hidden = { detail: { hide: true }, parse: "none" } as const;
	// The outer global derives already resolved this request's session and paid its global
	// rate-limit consume; each inner dispatch target reuses both instead of paying them again.
	// Authorization and per-route limits still run on the inner route.
	const innerDispatchFor =
		(source: Request): Dispatch =>
		(target) => {
			markCompatSessionReuse(source, target);
			markCompatRateLimitReuse(source, target);

			return dispatch(target);
		};
	for (const rewrite of API_1_6_REWRITES) {
		const route = rewrite.route;
		app.route(
			rewrite.method,
			rewrite.from,
			async ({ request, params, set }) => {
				reportUse(`${rewrite.method} /v1${rewrite.from}`);
				const dispatchInner = innerDispatchFor(request);
				if ("run" in rewrite) {
					const outer = await outerParts(rewrite, request, params);

					return await cacheableAnswer(withDeprecation(await rewrite.run(request, outer.source.parts, dispatchInner, set)), route, set);
				}
				const { target, outer, upload } = await rewriteTarget(rewrite, request, params);
				const answer = await dispatchInner(
					targetRequest(request, target, upload, {
						// A cached route stores the JSON body, so the answer must arrive uncompressed.
						parseAnswer: rewrite.reply !== undefined || route?.cache !== undefined,
						callerBody: outer.source.parsedBody,
					}),
				);
				if (!rewrite.reply) return await cacheableAnswer(withDeprecation(answer), route, set);

				return await cacheableAnswer(withDeprecation(await rewrite.reply(answer, outer.source.parts)), route, set);
			},
			{
				...hidden,
				...(route?.query === undefined ? {} : { query: route.query }),
				...(route?.params === undefined ? {} : { params: route.params }),
				...(route?.deduplicate === true ? { deduplicate: {} } : {}),
				...(route?.cache === undefined ? {} : { cache: route.cache }),
				...(route?.rateLimit === undefined ? {} : { rateLimit: route.rateLimit }),
			},
		);
	}

	return app;
}
