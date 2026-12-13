import { MetadataMergeBodySchema, MetadataMergePreviewSchema, MetadataMergeResultSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { IdParams } from "@/api/schemas/common/route-params.schema";
import { mergeMetadataTitles, previewMetadataMerge } from "@/services/admin/metadata/metadata-merge.service";

/** Manual merge and split of duplicate titles. `dryRun: true` previews either one without writing. */
export const adminMergeSplitRoutes = adminShell().post(
	"/metadata/:id/merge",
	async ({ params, body, actor }) => {
		if (body.dryRun === true) return await previewMetadataMerge({ targetId: params.id, sourceIds: body.sourceIds });

		return await mergeMetadataTitles({ targetId: params.id, sourceIds: body.sourceIds }, actor);
	},
	{
		rateLimit: routeLimit("admin-metadata-merge", 10),
		params: IdParams,
		body: MetadataMergeBodySchema,
		response: {
			...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
			409: "error.response",
			200: t.Union([MetadataMergePreviewSchema, MetadataMergeResultSchema]),
		},
		detail: {
			description:
				"With `dryRun: true`, report the files, episodes, provider ids, collections, ratings, watchlist, progress and history that would move and write nothing. Otherwise merge duplicate titles into this one in one transaction. Media files and their progress/history follow the target; duplicate episodes with conflicting numbering are refused. Provider ids, collections, ratings, watchlist and user ratings keep the target's value on collision. Empty sources are deleted and the counts are audited.",
		},
	},
);
