import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import {
	MetadataMergeBodySchema,
	MetadataMergePreviewSchema,
	MetadataMergeResultSchema,
	MetadataSplitBodySchema,
	MetadataSplitPreviewSchema,
	MetadataSplitResultSchema,
} from "@/api/schemas/admin-merge-split.schema";
import { ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { IdParams } from "@/api/schemas/route-params.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { mergeMetadataTitles, previewMetadataMerge } from "@/services/admin/metadata-merge.service";
import { previewMetadataSplit, splitMetadataTitle } from "@/services/admin/metadata-split.service";
import { adminShell } from "./admin-shell.routes";

/** Manual merge and split of duplicate titles. Both preview endpoints are read-only. */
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
	)
	.post("/metadata/:id/split/preview", async ({ params, body }) => await previewMetadataSplit({ metadataId: params.id, ...body }), {
		rateLimit: routeLimit("admin-metadata-split-preview", 30),
		params: IdParams,
		body: MetadataSplitBodySchema,
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: MetadataSplitPreviewSchema },
		detail: {
			description:
				"Preview a split by library or folder without writing anything. Folder groups with provider id tags are grouped by provider id (DEC-02); other folders are grouped by name. Reports the new titles, files, seasons, provider links and conflicts. Stable codes: metadata.split.foreign_metadata, metadata.split.no_files, metadata.split.no_op.",
		},
	})
	.post(
		"/metadata/:id/split",
		async ({ params, body, user, request }) =>
			await splitMetadataTitle({ metadataId: params.id, ...body }, actorContext({ user, request })),
		{
			rateLimit: routeLimit("admin-metadata-split", 10),
			params: IdParams,
			body: MetadataSplitBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: MetadataSplitResultSchema },
			detail: {
				description:
					"Split a title into one metadata record per library or folder group. The largest group stays on the original. New records carry only title, type and year plus a provider link when an id can be derived safely from the folder path; media files, seasons and dependent rows follow their group. The operation is audited with counts.",
			},
		},
	);
