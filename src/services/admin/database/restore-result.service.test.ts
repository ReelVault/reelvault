import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { env } from "@/config/env.config";
import { recoverRequestedRestoreRevert, RESTORE_MARKER_FILE_NAME } from "@/integrations/drizzle-orm/restore-marker.recovery";

import { readRestoreMarker } from "./database-restore.marker.utils";
import {
	acknowledgeRestoreResult,
	persistRestoreResult,
	readLastRestoreResult,
	readUnacknowledgedRestoreResult,
	restoreResultPath,
} from "./restore-result.service";

const dirs: string[] = [];

afterEach(async () => {
	setSystemTime();
	await rm(restoreResultPath(env.ROOT_DIR), { force: true });
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function restoredNotice(overrides: Partial<Parameters<typeof persistRestoreResult>[0]> = {}) {
	return {
		fileName: "nightly.sqlite",
		actorUserId: "admin-1",
		operationId: "11111111-1111-4111-8111-111111111111",
		outcome: "completed" as const,
		preRestoreBackup: "pre-restore.sqlite",
		preRestoreBackupPath: "/data/backups/pre-restore.sqlite",
		reverted: false,
		fingerprintMismatch: false,
		startedAt: "2026-01-01T11:59:00.000Z",
		durationMs: 60_000,
		...overrides,
	};
}

test("persists the terminal result once, keeps it until acknowledged, and retains it for status", async () => {
	setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
	const root = await mkdtemp(join(tmpdir(), "rv-restore-result-"));
	dirs.push(root);

	await persistRestoreResult(restoredNotice(), root);

	const pending = await readUnacknowledgedRestoreResult(root);
	expect(pending).toEqual({
		fileName: "nightly.sqlite",
		outcome: "completed",
		reverted: false,
		revertFailed: false,
		fingerprintMismatch: false,
		operationId: "11111111-1111-4111-8111-111111111111",
		preRestoreBackup: "pre-restore.sqlite",
		completedAt: "2026-01-01T12:00:00.000Z",
		durationMs: 60_000,
		acknowledged: false,
	});
	expect(await acknowledgeRestoreResult(root)).toBe(true);
	expect(await readUnacknowledgedRestoreResult(root)).toBeNull();
	expect(await acknowledgeRestoreResult(root)).toBe(true);
	expect(await readLastRestoreResult(root)).toMatchObject({ fileName: "nightly.sqlite", outcome: "completed", acknowledged: true });
	expect(JSON.parse(await readFile(restoreResultPath(root), "utf8"))).toMatchObject({ acknowledged: true });
});

test("reads a result file written before revertFailed existed as no refusal", async () => {
	const root = await mkdtemp(join(tmpdir(), "rv-restore-result-legacy-"));
	dirs.push(root);
	await Bun.write(
		restoreResultPath(root),
		`${JSON.stringify({
			fileName: "nightly.sqlite",
			outcome: "failed",
			reverted: true,
			fingerprintMismatch: false,
			operationId: "11111111-1111-4111-8111-111111111111",
			preRestoreBackup: "pre-restore.sqlite",
			completedAt: "2026-01-01T12:00:00.000Z",
			durationMs: null,
			acknowledged: false,
		})}\n`,
	);

	expect(await readUnacknowledgedRestoreResult(root)).toMatchObject({ outcome: "failed", reverted: true, revertFailed: false });
});

test("a refused safety copy reaches the persisted result as revertFailed", async () => {
	const root = await mkdtemp(join(tmpdir(), "rv-restore-result-refused-"));
	dirs.push(root);
	const dbFileName = "reelvault.sqlite";
	const dbPath = join(root, dbFileName);
	await Bun.write(join(root, "pre-restore.sqlite"), "not a sqlite database");
	await Bun.write(dbPath, "broken-restored-bytes");
	await Bun.write(
		join(root, RESTORE_MARKER_FILE_NAME),
		`${JSON.stringify({
			fileName: "nightly.sqlite",
			actorUserId: "admin-1",
			operationId: "11111111-1111-4111-8111-111111111111",
			outcome: "failed",
			path: dbPath,
			preRestoreBackup: "pre-restore.sqlite",
			preRestoreBackupPath: join(root, "pre-restore.sqlite"),
			revertRequested: true,
			startedAt: "2026-01-01T11:59:00.000Z",
		})}\n`,
	);

	expect(await recoverRequestedRestoreRevert(root, dbFileName)).toBe(false);
	const notice = await readRestoreMarker(root);
	if (!notice) throw new Error("the consumed marker must be reported");
	await persistRestoreResult(notice, root);

	const persisted = JSON.parse(await readFile(restoreResultPath(root), "utf8"));
	expect(persisted).toMatchObject({ outcome: "failed", reverted: false, revertFailed: true });
	expect(await readUnacknowledgedRestoreResult(root)).toMatchObject({ reverted: false, revertFailed: true });
});

test("reports a failed restore with its revert state and keeps a null duration when the marker had none", async () => {
	const root = await mkdtemp(join(tmpdir(), "rv-restore-result-failed-"));
	dirs.push(root);

	await persistRestoreResult(restoredNotice({ outcome: "failed", reverted: true, durationMs: null }), root);

	expect(await readUnacknowledgedRestoreResult(root)).toMatchObject({
		outcome: "failed",
		reverted: true,
		durationMs: null,
		acknowledged: false,
	});
});
