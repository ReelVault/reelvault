import { expect, test } from "bun:test";

import { newestVerifiedHint, replicationTimeoutMs, selectBackupsToDelete } from "./backup-targets.utils";

const NEWEST = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
const OLDER = "reelvault_backup_2026-11-28_00-00-00-000.sqlite";
const ABSENT = "reelvault_backup_2026-11-30_00-00-00-000.sqlite";
const NEWEST_FIRST = [NEWEST, OLDER];

test("trusts the verified hint while it is the newest candidate", () => {
	expect(newestVerifiedHint(NEWEST_FIRST, NEWEST)).toBe(NEWEST);
});

test("does not trust a verified hint that an older copy outranks", () => {
	expect(newestVerifiedHint(NEWEST_FIRST, OLDER)).toBeNull();
});

test("does not trust a verified hint missing from the listing", () => {
	expect(newestVerifiedHint(NEWEST_FIRST, ABSENT)).toBeNull();
});

test("does not trust any hint for an empty listing", () => {
	expect(newestVerifiedHint([], NEWEST)).toBeNull();
});

test("does not trust anything without a verified hint", () => {
	expect(newestVerifiedHint(NEWEST_FIRST, null)).toBeNull();
});

test("scales a remote replication timeout by payload size over a 128 KiB/s floor", () => {
	expect(replicationTimeoutMs(0)).toBe(30_000);
	expect(replicationTimeoutMs(128 * 1024)).toBe(31_000);
	expect(replicationTimeoutMs(128 * 1024 * 1024)).toBe(30_000 + 1024 * 1000);
});

test("deletes oldest first while keeping the newest copies and the verified one", () => {
	const names = [
		"reelvault_backup_2026-11-27_00-00-00-000.sqlite",
		"reelvault_backup_2026-11-29_00-00-00-000.sqlite",
		"reelvault_backup_2026-11-28_00-00-00-000.sqlite",
	];

	expect(selectBackupsToDelete(names, 1, "reelvault_backup_2026-11-27_00-00-00-000.sqlite")).toEqual([
		"reelvault_backup_2026-11-28_00-00-00-000.sqlite",
	]);
	expect(selectBackupsToDelete(names, 0, null)).toEqual([
		"reelvault_backup_2026-11-28_00-00-00-000.sqlite",
		"reelvault_backup_2026-11-27_00-00-00-000.sqlite",
	]);
});
