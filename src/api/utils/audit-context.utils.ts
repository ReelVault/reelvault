import type { AccountRole } from "@reelvault/sdk/common";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { getPermissions } from "@/services/auth/permissions/permission.service";

/**
 * The audit context of the acting caller: who acts, with which permissions and headers.
 *
 * The headers travel with the context so the audit service can resolve the
 * client IP and the request id once, in one place. The permissions travel with
 * it so a mutation can attach server-owned actions to the DTO it returns.
 */
export function actorContext(context: {
	user?: { id: string; role: AccountRole } | null | undefined;
	session?: { id: string } | null | undefined;
	request: Request;
}): AdminAuditContext {
	return {
		actorUserId: context.user?.id,
		sessionId: context.session?.id,
		permissions: getPermissions(context.user),
		headers: context.request.headers,
	};
}
