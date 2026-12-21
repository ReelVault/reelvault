import { rename } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";

import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { DomainError } from "@/utils/errors/domain.errors";
import { deleteFile, fileExists, statWithTimeout } from "@/utils/filesystem/file.utils";
import { isSubpath, resolveConfinedRealPath, resolveWithin } from "@/utils/filesystem/path.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { formatDateOnly } from "@/utils/time/time.utils";

import { getOrphanSidecarReport, invalidateOrphanSidecarReport } from "./orphan-sidecars.detector";
import { orphanSidecarsLog } from "./orphan-sidecars.logger";
import {
	ORPHAN_SIDECAR_ACTIONS,
	type OrphanSidecarEntry,
	type OrphanSidecarRecord,
	type OrphanSidecarsExport,
	type OrphanSidecarsPage,
	type OrphanSidecarsQuery,
	type OrphanSidecarTargetRequest,
} from "./orphan-sidecars.types";

const DEFAULT_LIMIT = 50;
const MAX_ACTION_PATHS = 200;
const EXPORT_MAX_ENTRIES = 10_000;
const WINDOWS_DRIVE_REGEX = /^[a-zA-Z]:/;

function invalidPath(path: string): DomainError {
	return new DomainError("validation", `Invalid orphan sidecar path: ${path}`, {
		code: "sidecar.path_invalid",
		params: { path },
	});
}

/** Rejects traversal before the path ever reaches the filesystem. */
function assertRelativePath(path: string): void {
	if (
		path.length === 0 ||
		path.includes("\0") ||
		path.includes("\\") ||
		path.startsWith("/") ||
		WINDOWS_DRIVE_REGEX.test(path) ||
		path.split("/").some((segment) => segment === ".." || segment === ".")
	) {
		throw invalidPath(path);
	}
}

function filterRecords(records: readonly OrphanSidecarRecord[], query: OrphanSidecarsQuery): OrphanSidecarRecord[] {
	const term = query.q?.trim().toLowerCase() ?? "";

	return records.filter((record) => {
		if (query.libraryId !== undefined && record.libraryId !== query.libraryId) return false;
		if (query.type !== undefined && record.type !== query.type) return false;
		if (term !== "" && !record.relativePath.toLowerCase().includes(term) && !record.libraryName.toLowerCase().includes(term)) return false;

		return true;
	});
}

function sortValue(record: OrphanSidecarRecord, field: NonNullable<OrphanSidecarsQuery["sortBy"]>): string | number {
	if (field === "library") return record.libraryName;
	if (field === "modifiedAt") return record.modifiedAtMs;
	if (field === "path") return record.relativePath;

	return record[field];
}

function sortRecords(records: readonly OrphanSidecarRecord[], query: OrphanSidecarsQuery): OrphanSidecarRecord[] {
	const field = query.sortBy ?? "path";

	// The detector returns records sorted by relative path and filtering preserves that order.
	if (field === "path" && query.sortOrder !== "desc") return [...records];

	const direction = query.sortOrder === "desc" ? -1 : 1;
	const decorated: Array<{ key: string | number; path: string; record: OrphanSidecarRecord }> = [];
	for (const record of records) {
		decorated.push({ key: sortValue(record, field), path: record.relativePath, record });
	}

	decorated.sort((a, b) => {
		let order: number;
		if (typeof a.key === "number" && typeof b.key === "number") {
			order = a.key - b.key;
		} else {
			order = String(a.key).localeCompare(String(b.key));
		}
		if (order === 0) return a.path.localeCompare(b.path);

		return order * direction;
	});

	const sorted: OrphanSidecarRecord[] = [];
	for (const entry of decorated) {
		sorted.push(entry.record);
	}

	return sorted;
}

function toEntry(record: OrphanSidecarRecord): OrphanSidecarEntry {
	return {
		path: record.relativePath,
		type: record.type,
		size: record.size,
		modifiedAt: new Date(record.modifiedAtMs).toISOString(),
		library: { id: record.libraryId, name: record.libraryName },
		actions: ORPHAN_SIDECAR_ACTIONS,
	};
}

/** Only paths present in the current orphan report are actionable: owned sidecars and arbitrary files are refused. */
async function resolveTargets(request: OrphanSidecarTargetRequest): Promise<OrphanSidecarRecord[]> {
	if (request.paths.length === 0 || request.paths.length > MAX_ACTION_PATHS) {
		throw new DomainError("validation", `An orphan action needs between 1 and ${MAX_ACTION_PATHS} paths`, {
			code: "sidecar.invalid_path_count",
			params: { max: MAX_ACTION_PATHS },
		});
	}

	const report = await getOrphanSidecarReport();
	const byKey = new Map(report.map((record) => [`${record.libraryId}\u0000${record.relativePath}`, record]));
	const targets: OrphanSidecarRecord[] = [];

	for (const path of request.paths) {
		assertRelativePath(path);
		const record = byKey.get(`${request.libraryId}\u0000${path}`);
		if (!(record && (await fileExists(record.absolutePath)))) {
			throw new DomainError("not_found", `Orphan sidecar not found: ${path}`, {
				code: "sidecar.not_found",
				params: { path },
			});
		}
		targets.push(record);
	}

	return targets;
}

function invalidTarget(targetFolder: string): DomainError {
	return new DomainError("validation", `Move target escapes the library: ${targetFolder}`, {
		code: "sidecar.target_invalid",
		params: { target: targetFolder },
	});
}

async function resolveMoveTarget(libraryRoot: string, targetFolder: string, activeRoots: ReadonlyArray<{ path: string }>): Promise<string> {
	let target: string;
	if (isAbsolute(targetFolder)) {
		target = resolve(targetFolder);
		if (!activeRoots.some((root) => isSubpath(target, root.path))) throw invalidTarget(targetFolder);
	} else {
		const within = resolveWithin(libraryRoot, targetFolder);
		if (!within) throw invalidTarget(targetFolder);
		target = within;
	}

	// A link planted inside a library can point outside it; only the resolved
	// real path is safe to stat and rename into.
	const real = await resolveConfinedRealPath(
		target,
		activeRoots.map((root) => root.path),
	);
	if (real.status !== "confined") throw invalidTarget(targetFolder);

	return real.path;
}

/** Admin use cases for the orphan NFO/sidecar report; the HTTP layer owns validation and the admin guard. */
export const orphanSidecarsService = {
	async list(query: OrphanSidecarsQuery): Promise<OrphanSidecarsPage> {
		return await runSafely(orphanSidecarsLog, "listOrphans", async () => {
			const records = sortRecords(filterRecords(await getOrphanSidecarReport(), query), query);
			const pagination = resolvePageParams(query, { defaultLimit: DEFAULT_LIMIT });
			const fields = parseFields({ fields: query.fields });
			const data = records
				.slice(pagination.offset, pagination.offset + pagination.limit)
				.map((record) => applyFields(toEntry(record), fields));

			return createPageResponse({ total: records.length, pagination, data });
		});
	},

	/** Deletes one or many reported orphans; `confirm: true` is mandatory and the paths are rechecked against the report. */
	async deleteOrphans(
		request: OrphanSidecarTargetRequest & { confirm?: boolean | undefined },
		context?: AdminAuditContext,
	): Promise<{ deletedCount: number }> {
		return await runSafely(orphanSidecarsLog, "deleteOrphans", async () => {
			if (request.confirm !== true) {
				throw new DomainError("validation", "Deleting orphan sidecars requires confirmation", {
					code: "sidecar.confirmation_required",
					params: { count: request.paths.length },
				});
			}

			const targets = await resolveTargets(request);
			let deletedCount = 0;
			try {
				for (const target of targets) {
					if (!(await deleteFile(target.absolutePath))) {
						throw new DomainError("internal", `Cannot delete orphan sidecar: ${target.relativePath}`, {
							code: "sidecar.delete_failed",
							params: { path: target.relativePath },
						});
					}
					deletedCount++;
				}
			} finally {
				if (deletedCount > 0) invalidateOrphanSidecarReport();
			}

			recordAuditSafe(
				{
					action: "delete",
					resourceType: "orphan_sidecar",
					resourceId: request.libraryId,
					summary: `deleted ${deletedCount} orphan sidecars`,
					after: { count: deletedCount, paths: targets.map((target) => target.relativePath) },
					context,
				},
				orphanSidecarsLog.logger,
			);

			return { deletedCount };
		});
	},

	/** Moves reported orphans into a folder confined to the library root; an existing destination is a conflict. */
	async moveOrphans(
		request: OrphanSidecarTargetRequest & { targetFolder: string },
		context?: AdminAuditContext,
	): Promise<{ movedCount: number; targetFolder: string }> {
		return await runSafely(orphanSidecarsLog, "moveOrphans", async () => {
			const [targets, roots] = await Promise.all([resolveTargets(request), librariesRepository.findActiveLibraryPaths()]);
			const target = await resolveMoveTarget(targets[0]?.libraryRoot ?? "", request.targetFolder, roots);
			let targetStats: Awaited<ReturnType<typeof statWithTimeout>>;
			try {
				targetStats = await statWithTimeout(target);
			} catch (error) {
				throw new DomainError("validation", `Move target cannot be read: ${request.targetFolder}`, {
					code: "sidecar.target_invalid",
					params: { target: request.targetFolder },
					cause: error,
				});
			}
			if (!targetStats.isDirectory()) {
				throw new DomainError("validation", `Move target is not a directory: ${request.targetFolder}`, {
					code: "sidecar.target_invalid",
					params: { target: request.targetFolder },
				});
			}

			for (const record of targets) {
				const destination = join(target, basename(record.absolutePath));
				if (destination !== record.absolutePath && (await fileExists(destination))) {
					throw new DomainError("conflict", `A file already exists at the move destination: ${destination}`, {
						code: "sidecar.target_exists",
						params: { target: request.targetFolder },
					});
				}
			}

			let movedCount = 0;
			try {
				for (const record of targets) {
					const destination = join(target, basename(record.absolutePath));
					try {
						await rename(record.absolutePath, destination);
					} catch (error) {
						throw new DomainError("internal", `Cannot move orphan sidecar: ${record.relativePath}`, {
							code: "sidecar.move_failed",
							params: { path: record.relativePath },
							cause: error,
						});
					}
					movedCount++;
				}
			} finally {
				if (movedCount > 0) invalidateOrphanSidecarReport();
			}

			recordAuditSafe(
				{
					action: "update",
					resourceType: "orphan_sidecar",
					resourceId: request.libraryId,
					summary: `moved ${movedCount} orphan sidecars to ${target}`,
					before: targets.map((record) => record.relativePath),
					after: { targetFolder: target, count: movedCount },
					context,
				},
				orphanSidecarsLog.logger,
			);

			return { movedCount, targetFolder: target };
		});
	},

	/** The full filtered report as a downloadable JSON list, capped so an export cannot grow without bound. */
	async exportReport(query: OrphanSidecarsExport, context?: AdminAuditContext) {
		return await runSafely(orphanSidecarsLog, "exportOrphans", async () => {
			const records = sortRecords(filterRecords(await getOrphanSidecarReport(), query), query);
			if (records.length > EXPORT_MAX_ENTRIES) {
				throw new DomainError("validation", `The orphan report holds at most ${EXPORT_MAX_ENTRIES} entries`, {
					code: "sidecar.export_too_large",
					params: { limit: EXPORT_MAX_ENTRIES },
				});
			}

			const items = records.map((record) => toEntry(record));
			const filename = `orphan-sidecars-${formatDateOnly(new Date(), "utc")}.json`;
			recordAuditSafe(
				{
					action: "create",
					resourceType: "orphan_sidecar_report",
					resourceId: query.libraryId ?? "all",
					summary: `exported ${items.length} orphan sidecars`,
					after: { count: items.length },
					context,
				},
				orphanSidecarsLog.logger,
			);

			return {
				body: JSON.stringify({ generatedAt: new Date().toISOString(), count: items.length, items }, null, 2),
				contentType: "application/json; charset=utf-8",
				filename,
				count: items.length,
			};
		});
	},
};
