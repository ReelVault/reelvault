import { DAY } from "@/config/server/server.constants";
import { usersRepository } from "@/repositories/users/users.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { revokeUserSessions } from "@/services/auth/sessions/session-revocation.service";
import { unique } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

/** At most this many accounts can have their sessions revoked in one bulk request. */
const REVOKE_SESSIONS_MAX_TARGETS = 100;

interface RevokeSessionsRequest {
	userIds?: string[] | undefined;
	role?: "admin" | "user" | undefined;
	banned?: boolean | undefined;
	/** Users whose most recent session activity is at least this many days old. */
	inactiveDays?: number | undefined;
	/** Exclude the acting administrator even when explicitly listed. Defaults to true. */
	excludeSelf?: boolean | undefined;
	dryRun?: boolean | undefined;
}

type RevokeSessionStatus = "revoked" | "would_revoke" | "skipped";

interface RevokeSessionsResult {
	matched: number;
	affected: number;
	results: Array<{ id: string; status: RevokeSessionStatus; errorCode?: string }>;
}

const logger = createLogger("AdminUserSessionsService");

function tooManyTargets(total: number): DomainError {
	return new DomainError("validation", `Session revocation accepts at most ${REVOKE_SESSIONS_MAX_TARGETS} users`, {
		code: "admin.session_revoke.too_many_targets",
		params: { total },
	});
}

/** Resolves explicit ids and scope matches into one deduplicated, bounded target list. */
async function resolveRevokeTargets(body: RevokeSessionsRequest): Promise<string[]> {
	const hasScope = body.role !== undefined || body.banned !== undefined || body.inactiveDays !== undefined;
	if (!(body.userIds?.length || hasScope)) {
		throw new DomainError("validation", "No users were selected for session revocation", { code: "admin.session_revoke.no_targets" });
	}

	const filters: Parameters<typeof usersRepository.findForAdministration>[0] = {};
	if (body.role !== undefined) filters.role = body.role;
	if (body.banned !== undefined) filters.status = body.banned ? "blocked" : "active";
	if (body.inactiveDays !== undefined) {
		filters.lastActiveTo = new Date(Date.now() - body.inactiveDays * DAY).toISOString();
	}

	let scopedIds: string[] = [];
	if (hasScope) {
		const page = await usersRepository.findForAdministration(filters, { limit: REVOKE_SESSIONS_MAX_TARGETS + 1, offset: 0 });
		if (page.total > REVOKE_SESSIONS_MAX_TARGETS) throw tooManyTargets(page.total);
		scopedIds = page.data.map((user) => user.id);
	}

	const targets = unique([...(body.userIds ?? []), ...scopedIds]);
	if (targets.length > REVOKE_SESSIONS_MAX_TARGETS) throw tooManyTargets(targets.length);

	return targets;
}

interface TargetScope {
	excludeSelf: boolean;
	isLastAdmin: boolean;
	actorUserId: string | undefined;
	dryRun: boolean;
}

/** Applies the safety guards to one target, then previews or performs the revocation. */
async function settleTarget(id: string, scope: TargetScope): Promise<RevokeSessionsResult["results"][number]> {
	if (scope.excludeSelf && id === scope.actorUserId) {
		return { id, status: "skipped", errorCode: "admin.session_revoke.self_excluded" };
	}

	const user = await usersRepository.findById(id);
	if (!user) return { id, status: "skipped", errorCode: "admin.session_revoke.user_not_found" };
	if (user.role === "admin" && scope.isLastAdmin) {
		return { id, status: "skipped", errorCode: "admin.last_admin_protected" };
	}
	if (scope.dryRun) return { id, status: "would_revoke" };

	try {
		await revokeUserSessions([id]);
		return { id, status: "revoked" };
	} catch (error) {
		logger.error("Failed to revoke a user's sessions", error, { userId: id });
		return { id, status: "skipped", errorCode: "admin.session_revoke.failed" };
	}
}

/**
 * Ends the sessions of explicit users and of everyone matching the scope.
 * The acting administrator and the last remaining admin are refused on the
 * server; a dry run resolves the same targets without touching a session.
 */
export async function revokeSessionsForAdministration(
	body: RevokeSessionsRequest,
	context?: AdminAuditContext,
): Promise<RevokeSessionsResult> {
	return await runSafely({ serviceName: "AdminUserSessionsService", logger }, "revokeSessions", async () => {
		const targets = await resolveRevokeTargets(body);
		const scope: TargetScope = {
			excludeSelf: body.excludeSelf !== false,
			isLastAdmin: (await usersRepository.countAdministrators()) <= 1,
			actorUserId: context?.actorUserId,
			dryRun: body.dryRun === true,
		};

		const results: RevokeSessionsResult["results"] = [];
		for (const id of targets) results.push(await settleTarget(id, scope));

		const affectedIds = results.filter((result) => result.status === "revoked" || result.status === "would_revoke").map((r) => r.id);
		// A dry run changes nothing, so there is no revocation to put on record.
		if (!scope.dryRun && affectedIds.length > 0) {
			recordAuditSafe(
				{
					action: "delete",
					resourceType: "user_session",
					resourceId: "bulk",
					after: { userIds: affectedIds, dryRun: false },
					context,
				},
				logger,
			);
		}

		return { matched: targets.length, affected: affectedIds.length, results };
	});
}
