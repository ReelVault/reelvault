import { ContinueWatchingResponseSchema, ContinueWatchingSortingSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { ClampedNumeric } from "./common.schema";

/**
 * `GET /me/continue-watching`: the SDK sort contract, the existing clamped page
 * size and the paused-title flag. The SDK response already types `pinned` and
 * `dismissedAt`, so no local response shape is needed.
 */
export const continueWatchingQuerySchema = t.Composite([
	ContinueWatchingSortingSchema,
	t.Object({
		limit: t.Optional(ClampedNumeric(1, 50)),
		includeDismissed: t.Optional(t.Boolean()),
	}),
]);

export { ContinueWatchingResponseSchema as continueWatchingResponseSchema };
