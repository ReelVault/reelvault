import type { TSchema } from "@sinclair/typebox";

/** Per-route Elysia registration options a legacy route keeps from its original registration. */
export interface LegacyRouteOptions {
	query?: TSchema | undefined;
	params?: TSchema | undefined;
	/** Opt into the request-dedup macro the original route used. */
	deduplicate?: boolean | undefined;
}

/** The response headers bag the router hands a legacy handler (Elysia's `set`). */
export interface LegacyResponseSet {
	headers: Record<string, unknown>;
}
