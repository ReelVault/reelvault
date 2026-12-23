import type { TSchema } from "@sinclair/typebox";

import type { CacheOptions } from "@/api/middleware/cache/response-cache.middleware";

/** Per-route Elysia registration options a legacy route keeps from its original registration. */
export interface LegacyRouteOptions {
	query?: TSchema | undefined;
	params?: TSchema | undefined;
	/** Opt into the request-dedup macro the original route used. */
	deduplicate?: boolean | undefined;
	/** Opt into the response cache the original route used, with the same options. */
	cache?: CacheOptions | undefined;
	/** Per-route budget for a legacy route whose 1.7 target cannot be dispatched (the inner route's limiter would not run). */
	rateLimit?: { name: string; max: number; windowMs: number } | undefined;
}

/** The response headers bag the router hands a legacy handler (Elysia's `set`). */
export interface LegacyResponseSet {
	headers: Record<string, unknown>;
}
