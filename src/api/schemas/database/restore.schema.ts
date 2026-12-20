import { AdminDatabaseRestorePreviewSchema, LibraryPathMappingSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

export const restoreBody = t.Object({
	fileName: t.String({ minLength: 1, maxLength: 255 }),
	force: t.Optional(t.Boolean()),
	pathRemap: t.Optional(t.Array(LibraryPathMappingSchema)),
});

export const restoreConfirmBody = t.Object({
	...restoreBody.properties,
	// Optional in the schema so a missing token is answered by the confirmation service's 409 code.
	confirmToken: t.Optional(t.String()),
	dryRun: t.Optional(
		t.Boolean({
			description:
				"Validate the restore and return its plan with a confirm token; the default. Pass false, with the token, to restore. A token sent without this field (a 1.6 client) also restores.",
		}),
	),
});

export const confirmedRestorePreviewSchema = t.Object({
	...AdminDatabaseRestorePreviewSchema.properties,
	// Server-side fields the SDK preview schema does not carry yet; a client ignores what it does not know.
	secretFingerprintMismatch: t.Boolean(),
	missingSecretFingerprint: t.Boolean(),
	confirmToken: t.String(),
	expiresAt: t.String(),
	operationId: t.String(),
});
