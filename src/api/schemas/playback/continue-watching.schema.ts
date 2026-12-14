import { ContinueWatchingItemSchema, ContinueWatchingSortingSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { ClampedNumeric } from "@/api/schemas/common/common.schema";

/**
 * `GET /me/continue-watching`: the SDK sort contract, the existing clamped page
 * size and the paused-title flag. Pinned titles stay exposed on the response
 * row even though the SDK contract omits the pin flag.
 */
export const continueWatchingQuerySchema = t.Composite([
	ContinueWatchingSortingSchema,
	t.Object({
		limit: t.Optional(ClampedNumeric(1, 50)),
		includeDismissed: t.Optional(t.Boolean()),
	}),
]);

export const continueWatchingResponseSchema = t.Object({
	data: t.Array(t.Object({ ...ContinueWatchingItemSchema.properties, pinned: t.Boolean() })),
});
