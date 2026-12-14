import { ContinueWatchingSortingSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { ClampedNumeric } from "@/api/schemas/common/common.schema";

/**
 * `GET /me/continue-watching`: the SDK sort contract, the existing clamped page
 * size and the paused-title flag. The response row is the SDK item schema
 * itself (it carries the required `pinned` flag).
 */
export const continueWatchingQuerySchema = t.Composite([
	ContinueWatchingSortingSchema,
	t.Object({
		limit: t.Optional(ClampedNumeric(1, 50)),
		includeDismissed: t.Optional(t.Boolean()),
	}),
]);
