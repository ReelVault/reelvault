import { AdminDatabaseBackupSchema, AdminDatabaseRestoreResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

/**
 * Additive manifest status for database backups. The SDK contracts stay unchanged:
 * these server-side schemas add one field without removing any existing one.
 */
export const BackupManifestStatusSchema = t.Union([t.Literal("valid"), t.Literal("legacy"), t.Literal("invalid")]);

export const AdminDatabaseBackupWithManifestSchema = t.Object({
	...AdminDatabaseBackupSchema.properties,
	manifestStatus: BackupManifestStatusSchema,
});

export const AdminDatabaseBackupWithManifestListSchema = t.Array(AdminDatabaseBackupWithManifestSchema);

/** A restore only returns here after the manifest passed verification, so `invalid` never reaches the response. */
export const AdminDatabaseRestoreWithManifestSchema = t.Object({
	...AdminDatabaseRestoreResponseSchema.properties,
	manifestStatus: t.Union([t.Literal("valid"), t.Literal("legacy")]),
});
