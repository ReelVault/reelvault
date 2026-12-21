import type { AdminDatabaseRestoreResponse } from "@reelvault/sdk/common";

import { env } from "@/config/env.config";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { createLogger } from "@/utils/logging/logger.utils";

import { databaseRestoreService, type RestorePreview } from "./database-restore.service";
import { consumeConfirmation, issueConfirmation, verifyConfirmation } from "./maintenance-confirmation.service";
import type { LibraryPathMapping } from "./restore-path-remap.utils";

const logger = createLogger("DatabaseRestoreRequest");

export interface RestoreRequestInput {
	readonly fileName: string;
	readonly force?: boolean | undefined;
	readonly pathRemap?: readonly LibraryPathMapping[] | undefined;
	readonly dryRun?: boolean | undefined;
	readonly confirmToken?: string | undefined;
	readonly actorUserId: string;
	readonly auditContext: AdminAuditContext;
	readonly signal?: AbortSignal | undefined;
	readonly origin?: "admin" | "setup" | undefined;
}

export type RestoreRequestResult =
	| {
			readonly preview: true;
			readonly body: RestorePreview & { confirmToken: string; expiresAt: string; operationId: string };
	  }
	| {
			readonly preview: false;
			readonly body: AdminDatabaseRestoreResponse & { manifestStatus: "valid" | "legacy" };
	  };

/** One restore preview/confirm flow shared by the admin and clean-install setup routes. */
export async function processDatabaseRestoreRequest(input: RestoreRequestInput): Promise<RestoreRequestResult> {
	const { preview, fingerprint } = await databaseRestoreService.previewWithFingerprint(input.fileName, env.ROOT_DIR, env.DB_FILE_NAME, {
		force: input.force,
		pathRemap: input.pathRemap,
	});
	if (input.dryRun === true || (input.dryRun === undefined && input.confirmToken === undefined)) {
		const confirmation = issueConfirmation({
			action: "database-restore",
			actorUserId: input.actorUserId,
			fingerprint,
			plan: preview,
		});

		return {
			preview: true,
			body: {
				...preview,
				confirmToken: confirmation.confirmToken,
				expiresAt: confirmation.expiresAt,
				operationId: confirmation.operationId,
			},
		};
	}

	const verification = {
		token: input.confirmToken,
		action: "database-restore" as const,
		actorUserId: input.actorUserId,
		fingerprint,
	};
	const { operationId } = verifyConfirmation(verification);
	const result = await databaseRestoreService.restore(input.fileName, env.ROOT_DIR, env.DB_FILE_NAME, process.cwd(), {
		force: input.force,
		pathRemap: input.pathRemap,
		signal: input.signal,
		operationId,
		actorUserId: input.actorUserId,
		// Consumed atomically after the restore guards pass and before the first write/restart, so a
		// stream-blocked attempt keeps the token while a replay or expiry cannot race the queued restart.
		onValidated: () => {
			consumeConfirmation(verification);
		},
	});
	recordAuditSafe(
		{
			action: "update",
			resourceType: "database_restore",
			resourceId: input.fileName,
			after: { restarting: result.restarting, operationId, ...(input.origin === "setup" ? { origin: "setup" } : {}) },
			context: input.auditContext,
		},
		logger,
	);

	return { preview: false, body: result };
}
