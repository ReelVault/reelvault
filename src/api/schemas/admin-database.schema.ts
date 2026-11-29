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

export const LibraryPathMappingSchema = t.Object({ from: t.String({ minLength: 1 }), to: t.String({ minLength: 1 }) });

/** Read-only restore preview. Never returned while the backup fails any validation. */
export const AdminDatabaseRestorePreviewSchema = t.Object({
	fileName: t.String(),
	manifestStatus: t.Union([t.Literal("valid"), t.Literal("legacy")]),
	backup: t.Object({
		fileName: t.String(),
		sizeBytes: t.Integer(),
		createdAt: t.String(),
		serverVersion: t.String(),
		schemaVersion: t.Union([t.String(), t.Null()]),
		migrationTags: t.Array(t.String()),
	}),
	tables: t.Array(t.Object({ table: t.String(), rows: t.Integer() })),
	migration: t.Object({
		direction: t.Union([t.Literal("upgrade"), t.Literal("downgrade"), t.Literal("same")], {
			description:
				"`upgrade` means the backup's schema is older than live: after the restore the database is migrated forward to the current version. `downgrade` means the backup is newer than live; no downgrade migration is ever run.",
		}),
		backupApplied: t.Integer(),
		liveApplied: t.Integer(),
		liveTotal: t.Integer(),
		pendingAfterRestore: t.Integer(),
		backupTags: t.Array(t.String()),
	}),
	activeStreams: t.Integer(),
	blockedByStreams: t.Boolean(),
	diskSpace: t.Object({ requiredBytes: t.Integer(), availableBytes: t.Integer(), sufficient: t.Boolean() }),
	pathRemap: t.Object({
		mappings: t.Array(LibraryPathMappingSchema),
		rewrites: t.Object({ libraryPaths: t.Integer(), mediaFiles: t.Integer() }),
		unmappedRoots: t.Array(t.String()),
	}),
});
