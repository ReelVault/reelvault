import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { MetadataMergeBodySchema, MetadataMergePreviewSchema, MetadataMergeResultSchema } from "@/api/schemas/admin-merge-split.schema";
import { ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { IdParams } from "@/api/schemas/route-params.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { mergeMetadataTitles, previewMetadataMerge } from "@/services/admin/metadata-merge.service";
import { adminShell } from "./admin-shell.routes";

/** Manual merge of duplicate titles. The preview endpoint is read-only. */
export const adminMergeSplitRoutes = adminShell({ tags: ["Admin"] })
	.post(
		"/metadata/:id/merge/preview",
		async ({ params, body }) => await previewMetadataMerge({ targetId: params.id, sourceIds: body.sourceIds }),
		{
			rateLimit: routeLimit("admin-metadata-merge-preview", 30),
			params: IdParams,
			body: MetadataMergeBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: MetadataMergePreviewSchema },
			detail: {
				description:
					"Preview a merge of up to 20 duplicate titles into this one without writing anything. Reports files, episodes, provider ids, collections, ratings, watchlist, progress and history that would move, plus collisions where the target wins. Stable codes: metadata.merge.same_id, metadata.merge.duplicate_source, metadata.merge.too_many_sources, metadata.merge.foreign_target, metadata.merge.foreign_source, metadata.merge.type_mismatch, metadata.merge.episode_conflict, metadata.merge.no_op, metadata.merge.no_sources.",
			},
		},
	)
	.post(
		"/metadata/:id/merge",
		async ({ params, body, user, request }) =>
			await mergeMetadataTitles({ targetId: params.id, sourceIds: body.sourceIds }, actorContext({ user, request })),
		{
			rateLimit: routeLimit("admin-metadata-merge", 10),
			params: IdParams,
			body: MetadataMergeBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 409: "error.response", 200: MetadataMergeResultSchema },
			detail: {
				description:
					"Merge duplicate titles into this one in one transaction. Media files and their progress/history follow the target; duplicate episodes with conflicting numbering are refused. Provider ids, collections, ratings, watchlist and user ratings keep the target's value on collision. Empty sources are deleted and the counts are audited.",
			},
		},
	);
