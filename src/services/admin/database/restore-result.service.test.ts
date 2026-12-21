import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { env } from "@/config/env.config";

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
