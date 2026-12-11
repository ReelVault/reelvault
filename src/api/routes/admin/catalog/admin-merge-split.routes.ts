import {
	MetadataMergeBodySchema,
	MetadataMergePreviewSchema,
	MetadataMergeResultSchema,
	MetadataSplitBodySchema,
	MetadataSplitPreviewSchema,
	MetadataSplitResultSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { IdParams } from "@/api/schemas/common/route-params.schema";
import { mergeMetadataTitles, previewMetadataMerge } from "@/services/admin/metadata/metadata-merge.service";
import { previewMetadataSplit, splitMetadataTitle } from "@/services/admin/metadata/metadata-split.service";

/** Manual merge and split of duplicate titles. `dryRun: true` previews either one without writing. */
export const adminMergeSplitRoutes = adminShell()
	.post(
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
	)
	.post(
		"/metadata/:id/split",
		async ({ params, body, actor }) => {
			const { dryRun, ...options } = body;
			if (dryRun === true) return await previewMetadataSplit({ metadataId: params.id, ...options });

			return await splitMetadataTitle({ metadataId: params.id, ...options }, actor);
		},
		{
			rateLimit: routeLimit("admin-metadata-split", 10),
			params: IdParams,
			body: MetadataSplitBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: t.Union([MetadataSplitPreviewSchema, MetadataSplitResultSchema]) },
			detail: {
				description:
					"With `dryRun: true`, report the new titles and what would move without writing. Otherwise split a title into one metadata record per library or folder group. The largest group stays on the original. New records carry only title, type and year plus a provider link when an id can be derived safely from the folder path; media files, seasons and dependent rows follow their group. The operation is audited with counts.",
			},
		},
	);
