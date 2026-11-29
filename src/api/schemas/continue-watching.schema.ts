import { ContinueWatchingItemSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { ClampedNumeric } from "./common.schema";

/** Server-side sorting of the continue-watching row; `pinned` groups pinned titles ahead of the rest. */
export const continueWatchingQuerySchema = t.Object({
	limit: t.Optional(ClampedNumeric(1, 50)),
	sortBy: t.Optional(t.Union([t.Literal("lastWatched"), t.Literal("title"), t.Literal("addedAt"), t.Literal("pinned")])),
	sortOrder: t.Optional(t.Union([t.Literal("asc"), t.Literal("desc")])),
});

/** The SDK item plus the profile's pin state; no SDK contract change is needed for the flag. */
export const continueWatchingResponseSchema = t.Object({
	data: t.Array(t.Composite([ContinueWatchingItemSchema, t.Object({ pinned: t.Boolean() })])),
});
