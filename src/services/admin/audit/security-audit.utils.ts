import type { Logger } from "@reelvault/sdk/common";

import { getStampedClientIp } from "@/utils/http/client-ip.utils";
import { isRecord } from "@/utils/types/type.utils";

import { recordAuditSafe } from "./admin-audit.service";
import type { AdminAuditRecord } from "./audit-context.types";

/**
 * Records a security event on both streams: a warn-level structured log line for
 * the live log view and an admin audit row with the caller IP/User-Agent/request
 * id. Callers pass stable codes and identifiers only — never passwords, tokens,
 * codes or request bodies.
 */
export function recordSecurityEvent(logger: Logger, record: AdminAuditRecord): void {
	const after = isRecord(record.after) ? record.after : undefined;
	const outcome = after && typeof after.outcome === "string" ? after.outcome : undefined;
	const code = after && typeof after.code === "string" ? after.code : undefined;
	const clientIp = record.context?.headers ? getStampedClientIp(record.context.headers) : null;

	logger.warn("Security event", {
		event: record.resourceType,
		action: record.action,
		...(outcome ? { outcome } : {}),
		...(code ? { code } : {}),
		...(record.context?.actorUserId ? { actorUserId: record.context.actorUserId } : {}),
		...(record.resourceId ? { resourceId: record.resourceId } : {}),
		...(clientIp ? { clientIp } : {}),
	});
	recordAuditSafe(record, logger);
}
