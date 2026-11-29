import { MediaFileVideoStreamSchema, MediaFileWithRelationSchema, ProjectedResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

const streamWithColorRange = t.Object({
	...MediaFileVideoStreamSchema.properties,
	colorRange: t.Union([t.String(), t.Null()]),
});

/** The probed luma range lives on the stream row, outside the published SDK contract. */
export const MediaFileWithColorRangeSchema = ProjectedResponseSchema(
	t.Object({
		...MediaFileWithRelationSchema.properties,
		videoStreams: t.Array(streamWithColorRange),
	}),
);
