import { t } from "elysia";

export const RefreshMetadataSchema = t.Object(
	{
		metadataId: t.Optional(
			t.String({ description: "Metadata ID to refresh. If omitted, refreshes all metadata and downloads missing images." }),
		),
		metadataIds: t.Optional(
			t.Array(t.String(), {
				description: "Batch of metadata IDs to refresh (e.g. the missing-translation admin filter). Takes precedence over metadataId.",
			}),
		),
	},
	{
		description: "Request a metadata refresh and image download",
	},
);
