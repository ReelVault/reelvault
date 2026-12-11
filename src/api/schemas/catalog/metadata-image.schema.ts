import { MetadataImageOptionSchema, SelectMetadataImageSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

/**
 * The SDK image DTOs still list only poster/backdrop. Keep their fields and widen
 * just the type slot so provider logos can be offered, selected and uploaded.
 */
export const CatalogImageTypeSchema = t.Union([t.Literal("poster"), t.Literal("backdrop"), t.Literal("logo")]);

export const CatalogImageOptionSchema = t.Composite([
	t.Omit(MetadataImageOptionSchema, ["type"]),
	t.Object({ type: CatalogImageTypeSchema }),
]);

export const SelectCatalogImageSchema = t.Composite([
	t.Omit(SelectMetadataImageSchema, ["type"]),
	t.Object({ type: CatalogImageTypeSchema }),
]);
