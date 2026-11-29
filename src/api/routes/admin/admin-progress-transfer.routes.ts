import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import {
	SeriesProgressTransferBodySchema,
	SeriesProgressTransferPreviewSchema,
	SeriesProgressTransferResultSchema,
} from "@/api/schemas/admin-progress-transfer.schema";
import { ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { UserIdParams } from "@/api/schemas/route-params.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { previewSeriesProgressTransfer, transferSeriesProgress } from "@/services/admin/progress-transfer.service";
import { adminShell } from "./admin-shell.routes";

/**
 * Admin transfer of a series' progress and watched history between two profiles
 * of one account. Both endpoints share the body; the preview writes nothing.
 */
export const adminProgressTransferRoutes = adminShell({ tags: ["Admin"] })
	.post(
		"/users/:userId/profiles/progress-transfer/preview",
		async ({ params, body }) => await previewSeriesProgressTransfer({ ...body, userId: params.userId }),
		{
			rateLimit: routeLimit("admin-progress-transfer-preview", 30),
			params: UserIdParams,
			body: SeriesProgressTransferBodySchema,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: SeriesProgressTransferPreviewSchema },
			detail: {
				description:
					"Preview a series progress transfer without writing anything. Both profiles must belong to the account. Collisions are settled by newest watched date per file and UTC day (progress by row update time); equal dates keep the target. Stable codes: progress_transfer.foreign_profile, progress_transfer.foreign_series, progress_transfer.same_profile, progress_transfer.no_progress.",
			},
		},
	)
	.post(
		"/users/:userId/profiles/progress-transfer",
		async ({ params, body, user, request }) =>
			await transferSeriesProgress({ ...body, userId: params.userId }, actorContext({ user, request })),
		{
			rateLimit: routeLimit("admin-progress-transfer", 10),
			params: UserIdParams,
			body: SeriesProgressTransferBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: SeriesProgressTransferResultSchema },
			detail: {
				description:
					"Copy or move a series' progress and watched history to another profile of the same account. `copy` keeps the source rows; `move` deletes them in the same transaction. Collisions by watched date use newest-wins (progress by row update time). The transfer is audited with source, target and counts.",
			},
		},
	);
