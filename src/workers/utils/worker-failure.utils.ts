import { type ErrorCode, isErrorCode } from "@reelvault/sdk/common";

import type { WorkerFailureDetails, WorkerItem } from "@/repositories/workers/worker-jobs.types";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

/** The notification title an admin can always translate, even for an unnamed failure. */
const WORKER_FAILURE_LABEL_KEY = "notification.worker_failed";
const GENERIC_FAILURE_CODE: ErrorCode = "worker.execution_failed";
const ABANDONED_FAILURE_CODE: ErrorCode = "worker.execution_abandoned";
const MAX_CODE_LENGTH = 120;
const MAX_PARAM_LENGTH = 200;
const MAX_PARAMS = 8;
const STABLE_CODE = /^[a-z][a-z0-9_.]{2,119}$/i;
const SENSITIVE_PARAM_KEY = /^(?:password|passwd|secret|token|credential|api-?key|authorization|stack|trace|cause|sql)$/i;
const SQLISH_VALUE = /^\s*(?:select|insert|update|delete|drop|alter|create)\s+[\w*`"[(]/i;
const ABORT_REASONS = new Set(["cancel", "rescue", "shutdown", "timeout"]);

/** Only values a translation can interpolate safely: no paths, URLs, SQL or long opaque strings. */
function safeParamValue(value: unknown): value is string | number | boolean | null {
	if (value === null) return true;
	if (typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (typeof value !== "string") return false;
	if (value.length === 0 || value.length > MAX_PARAM_LENGTH) return false;
	if (value.includes("/") || value.includes("\\")) return false;
	if (SQLISH_VALUE.test(value)) return false;

	return true;
}

function scrubParams(params: Record<string, unknown> | undefined): WorkerFailureDetails["params"] {
	const safe: WorkerFailureDetails["params"] = {};
	for (const [key, value] of Object.entries(params ?? {})) {
		if (Object.keys(safe).length >= MAX_PARAMS || SENSITIVE_PARAM_KEY.test(key) || !safeParamValue(value)) continue;

		safe[key] = value;
	}

	return safe;
}

function stableCode(code: string | undefined): string | undefined {
	return code && code.length <= MAX_CODE_LENGTH && STABLE_CODE.test(code) ? code : undefined;
}

/** DomainError codes are the server's stable, translatable identifiers; every other error is unnamed. */
export function buildWorkerFailureDetails(error: unknown, item: WorkerItem): WorkerFailureDetails {
	const domainError = error instanceof DomainError ? error : undefined;
	const domainCode = stableCode(domainError?.code);
	const code: ErrorCode = domainCode && isErrorCode(domainCode) ? domainCode : GENERIC_FAILURE_CODE;

	return {
		code,
		params: scrubParams(domainError?.params),
		jobType: item.workerId,
		jobId: item.id,
		attempts: item.attempts,
		labelKey: domainError ? (domainCode ?? code) : WORKER_FAILURE_LABEL_KEY,
	};
}

/** A force-released execution has no thrown error to read; its abort reason is the only safe detail. */
export function buildAbandonedWorkerFailureDetails(item: WorkerItem, reason: string | undefined): WorkerFailureDetails {
	return {
		code: ABANDONED_FAILURE_CODE,
		params: reason && ABORT_REASONS.has(reason) ? { reason } : {},
		jobType: item.workerId,
		jobId: item.id,
		attempts: item.attempts,
		labelKey: WORKER_FAILURE_LABEL_KEY,
	};
}

/** Guards the JSON read back from a failed job before it is surfaced on the admin DTO. */
export function isWorkerFailureDetails(value: unknown): value is WorkerFailureDetails {
	if (!isRecord(value)) return false;
	if (typeof value.code !== "string" || typeof value.labelKey !== "string") return false;
	if (!(isErrorCode(value.code) && stableCode(value.labelKey))) return false;
	if (typeof value.jobType !== "string" || typeof value.jobId !== "string") return false;
	if (typeof value.attempts !== "number" || !Number.isInteger(value.attempts) || value.attempts < 0) return false;
	if (!isRecord(value.params)) return false;
	for (const [key, param] of Object.entries(value.params)) {
		if (SENSITIVE_PARAM_KEY.test(key) || !safeParamValue(param)) return false;
	}

	return true;
}
