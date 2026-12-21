import type { Permission } from "@reelvault/sdk/common";

import type { AdminAuditChange } from "@/repositories/admin/admin-audit.repository";

/**
 * The audit context of the acting caller: who acts and with which headers.
 *
 * The headers travel with the context so the audit service can resolve the
 * client IP and the request id once, in one place.
 */
export interface AdminAuditContext {
	actorUserId?: string | undefined;
	/**
	 * The actor's identity as the authenticated session resolved it, so the audit
	 * snapshot needs no primary-key read of the account. The session user IS the
	 * actor; it can trail a rename by the session cache's 5 s window. A context
	 * without it (plugins, security events) still falls back to reading the row.
	 */
	actorEmail?: string | undefined;
	actorName?: string | undefined;
	/** The acting session, so a mutation can refuse to end the caller's own session by id. */
	sessionId?: string | undefined;
	/** The acting session's permissions, used for the actions on a returned DTO. */
	permissions?: readonly Permission[] | undefined;
	requestId?: string | undefined;
	headers?: Headers | undefined;
	/** Set when a plugin capability performs the write; flattened into the audit's resource name. */
	sourcePluginId?: string | undefined;
}

/** One audited change with the context of the caller. */
export interface AdminAuditRecord extends AdminAuditChange {
	context?: AdminAuditContext | undefined;
}
