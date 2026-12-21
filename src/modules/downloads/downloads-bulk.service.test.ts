import { expect, test } from "bun:test";

import type { DownloadRow } from "@/repositories/downloads/downloads.repository";
import { DomainError } from "@/utils/errors/domain.errors";

import { runBulkDownloadAction } from "./downloads-bulk.service";

/** The owned row the fake hands back: the media file id names the job, so access and retry failures key off it. */
function ownedRow(jobId: string): DownloadRow {
	return {
		id: jobId,
		profileId: "profile-1",
		mediaFileId: `mf-${jobId}`,
		quality: "720p-mobile",
		status: "failed",
		progressPercent: 0,
		sizeBytes: null,
		fileName: null,
		errorText: null,
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		updatedAt: new Date("2026-01-01T00:00:00.000Z"),
	};
}

interface BulkScript {
	cancelFailures?: ReadonlyMap<string, unknown>;
	deleteFailures?: ReadonlyMap<string, unknown>;
	lookupFailures?: ReadonlySet<string>;
	accessFailures?: ReadonlySet<string>;
	retryFailures?: ReadonlySet<string>;
	slowIds?: ReadonlySet<string>;
}

/**
 * The per-job handlers as the downloads service injects them: each stage records its call, yields like real async
 * work, and fails for the ids the script names. A slow id yields extra microtasks so completion order can differ
 * from input order.
 */
function makeTargets(script: BulkScript) {
	const calls: string[] = [];
	const tick = async (jobId: string) => {
		await Promise.resolve();
		if (script.slowIds?.has(jobId)) {
			for (let index = 0; index < 5; index++) await Promise.resolve();
		}
	};
	const throwIfFailed = (failures: ReadonlyMap<string, unknown> | undefined, jobId: string) => {
		if (!failures?.has(jobId)) return;
		throw failures.get(jobId);
	};
	const targets = {
		async cancelForProfile(jobId: string) {
			calls.push(`cancel:${jobId}`);
			await tick(jobId);
			throwIfFailed(script.cancelFailures, jobId);

			return { success: true as const };
		},
		async deleteForProfile(jobId: string) {
			calls.push(`delete:${jobId}`);
			await tick(jobId);
			throwIfFailed(script.deleteFailures, jobId);

			return { success: true as const };
		},
		async ownedDownloadForProfile(jobId: string) {
			calls.push(`owned:${jobId}`);
			await tick(jobId);
			if (script.lookupFailures?.has(jobId)) {
				throw new DomainError("not_found", "missing download", { code: "entity.not_found" });
			}

			return ownedRow(jobId);
		},
		async retryForRow(row: DownloadRow) {
			calls.push(`retry:${row.id}`);
			await tick(row.id);
			if (script.retryFailures?.has(row.id)) {
				throw new DomainError("conflict", "not retryable", { code: "downloads.not_retryable" });
			}

			return { id: row.id };
		},
	};
	const assertAccess = async (mediaFileId: string) => {
		calls.push(`access:${mediaFileId}`);
		await Promise.resolve();
		if (script.accessFailures?.has(mediaFileId)) {
			throw new DomainError("forbidden", "no stream access", { code: "media.access_denied" });
		}
	};

	return { targets, assertAccess, calls };
}

test("reports each cancelled job in input order when the first job finishes last", async () => {
	const { targets, assertAccess } = makeTargets({ slowIds: new Set(["job-slow"]) });

	const out = await runBulkDownloadAction("profile-1", { action: "cancel", jobIds: ["job-slow", "job-2", "job-3"] }, targets, assertAccess);

	expect(out).toEqual({
		dryRun: false,
		summary: { ok: 3, failed: 0, skipped: 0 },
		results: [
			{ id: "job-slow", status: "ok" },
			{ id: "job-2", status: "ok" },
			{ id: "job-3", status: "ok" },
		],
	});
});

test("keeps the jobs after a completed job that refuses to cancel", async () => {
	const { targets, assertAccess } = makeTargets({
		cancelFailures: new Map([["job-completed", new DomainError("conflict", "already completed", { code: "completed_download_cancel" })]]),
	});

	const out = await runBulkDownloadAction(
		"profile-1",
		{ action: "cancel", jobIds: ["job-pending", "job-completed", "job-after"] },
		targets,
		assertAccess,
	);

	expect(out).toEqual({
		dryRun: false,
		summary: { ok: 2, failed: 1, skipped: 0 },
		results: [
			{ id: "job-pending", status: "ok" },
			{ id: "job-completed", status: "error", code: "completed_download_cancel" },
			{ id: "job-after", status: "ok" },
		],
	});
});

test("reports a per-job code for every job when all cancellations fail", async () => {
	const { targets, assertAccess } = makeTargets({
		cancelFailures: new Map<string, unknown>([
			["job-completed", new DomainError("conflict", "already completed", { code: "completed_download_cancel" })],
			["job-missing", new DomainError("not_found", "missing download", { code: "entity.not_found" })],
			["job-broken", new Error("boom")],
		]),
	});

	const out = await runBulkDownloadAction(
		"profile-1",
		{ action: "cancel", jobIds: ["job-completed", "job-missing", "job-broken"] },
		targets,
		assertAccess,
	);

	expect(out).toEqual({
		dryRun: false,
		summary: { ok: 0, failed: 3, skipped: 0 },
		results: [
			{ id: "job-completed", status: "error", code: "completed_download_cancel" },
			{ id: "job-missing", status: "error", code: "entity.not_found" },
			{ id: "job-broken", status: "error", code: "downloads.bulk_failed" },
		],
	});
});

test("returns no results for an empty selection", async () => {
	const { targets, assertAccess } = makeTargets({});

	const out = await runBulkDownloadAction("profile-1", { action: "cancel", jobIds: [] }, targets, assertAccess);

	expect(out).toEqual({ dryRun: false, summary: { ok: 0, failed: 0, skipped: 0 }, results: [] });
});

test("reports lookup, access and retry failures per job while the other retries succeed", async () => {
	const { targets, assertAccess } = makeTargets({
		lookupFailures: new Set(["job-missing"]),
		accessFailures: new Set(["mf-job-blocked"]),
		retryFailures: new Set(["job-refused"]),
	});

	const out = await runBulkDownloadAction(
		"profile-1",
		{ action: "retry", jobIds: ["job-ok-1", "job-missing", "job-blocked", "job-refused", "job-ok-2"] },
		targets,
		assertAccess,
	);

	expect(out).toEqual({
		dryRun: false,
		summary: { ok: 2, failed: 3, skipped: 0 },
		results: [
			{ id: "job-ok-1", status: "ok" },
			{ id: "job-missing", status: "error", code: "entity.not_found" },
			{ id: "job-blocked", status: "error", code: "media.access_denied" },
			{ id: "job-refused", status: "error", code: "downloads.not_retryable" },
			{ id: "job-ok-2", status: "ok" },
		],
	});
});

test("deletes the owned jobs around one that is already gone", async () => {
	const { targets, assertAccess } = makeTargets({
		deleteFailures: new Map([["job-gone", new DomainError("not_found", "missing download", { code: "entity.not_found" })]]),
	});

	const out = await runBulkDownloadAction("profile-1", { action: "delete", jobIds: ["job-1", "job-gone", "job-2"] }, targets, assertAccess);

	expect(out).toEqual({
		dryRun: false,
		summary: { ok: 2, failed: 1, skipped: 0 },
		results: [
			{ id: "job-1", status: "ok" },
			{ id: "job-gone", status: "error", code: "entity.not_found" },
			{ id: "job-2", status: "ok" },
		],
	});
});

test("runs a duplicated job id once", async () => {
	const { targets, assertAccess, calls } = makeTargets({});

	const out = await runBulkDownloadAction(
		"profile-1",
		{ action: "cancel", jobIds: ["job-1", "job-2", "job-1", "job-2", "job-1"] },
		targets,
		assertAccess,
	);

	expect(out).toEqual({
		dryRun: false,
		summary: { ok: 2, failed: 0, skipped: 0 },
		results: [
			{ id: "job-1", status: "ok" },
			{ id: "job-2", status: "ok" },
		],
	});
	expect(calls.filter((call) => call === "cancel:job-1")).toEqual(["cancel:job-1"]);
	expect(calls.filter((call) => call === "cancel:job-2")).toEqual(["cancel:job-2"]);
});

test("reads each owned job row once per bulk retry", async () => {
	const { targets, assertAccess, calls } = makeTargets({});

	const out = await runBulkDownloadAction("profile-1", { action: "retry", jobIds: ["job-1", "job-2"] }, targets, assertAccess);

	expect(out).toEqual({
		dryRun: false,
		summary: { ok: 2, failed: 0, skipped: 0 },
		results: [
			{ id: "job-1", status: "ok" },
			{ id: "job-2", status: "ok" },
		],
	});
	expect(calls.filter((call) => call.startsWith("owned:")).toSorted()).toEqual(["owned:job-1", "owned:job-2"]);
});

test("refuses fifty-one jobs in one bulk request", async () => {
	const { targets, assertAccess, calls } = makeTargets({});

	await expect(
		runBulkDownloadAction(
			"profile-1",
			{ action: "cancel", jobIds: Array.from({ length: 51 }, (_, index) => `job-${index}`) },
			targets,
			assertAccess,
		),
	).rejects.toMatchObject({ category: "validation", code: "downloads.bulk_too_many" });
	expect(calls).toEqual([]);
});
