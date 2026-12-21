import { ContinueWatchingSortingSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

import { BoundedNumeric } from "@/api/schemas/common/common.schema";

/**
 * `GET /me/continue-watching`: the SDK sort contract, the SDK-bounded page size
 * (1–50, refused outside it) and the paused-title flag. The response row is the
 * SDK item schema itself (it carries the required `pinned` flag).
 */
export const continueWatchingQuerySchema = t.Composite([
	ContinueWatchingSortingSchema,
	t.Object({
		limit: t.Optional(BoundedNumeric(1, 50)),
		includeDismissed: t.Optional(t.Boolean()),
	}),
]);
