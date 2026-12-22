import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { metric, printTable, summarizeLatencies, task } from "benchkit";

import { swapBackFromPrevious, swapIntoPlace } from "@/services/updates/update-swap.utils";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

/**
 * Update swap and rollback on a synthetic install root: the live server set is
 * moved into `.previous/` and the staged release moved in (rename-only, so the
 * cost is marker writes plus a fixed set of syscalls), then rolled back.
 * Archive extraction, download and restart are not part of this benchmark.
 */
export const meta = { description: "Update install swap + rollback (synthetic install root, rename-based)" };

const ROUNDS = 20;
const FILES_PER_DIR = 200;
const COMPONENT_NAMES = ["server", "bun", "bin"] as const;

function writeTree(dir: string, tag: string): void {
	mkdirSync(dir, { recursive: true });
	for (let index = 0; index < FILES_PER_DIR; index++) writeFileSync(join(dir, `file-${index}.txt`), tag);
}

/** Live install plus a staged release, the layout `swapIntoPlace` expects. */
function prepareInstall(root: string): string {
	for (const name of COMPONENT_NAMES) writeTree(join(root, name), "old");
	writeFileSync(join(root, "start.sh"), "old");
	const staged = join(root, "staging", "server");
	for (const name of COMPONENT_NAMES) writeTree(join(staged, name), "new");
	writeFileSync(join(staged, "start.sh"), "new");

	return staged;
}

task("updates: swap and rollback", () => {
	const root = mkdtempSync(join(tmpdir(), "reelvault-benchmark-updates-"));
	try {
		const swapTimes: number[] = [];
		const rollbackTimes: number[] = [];
		for (let round = 0; round < ROUNDS; round++) {
			const staged = prepareInstall(root);
			const swapStartedAt = performance.now();
			swapIntoPlace(root, staged, "server", "1.0.0", { metadata: { schemaVersion: null, backupFileName: null } });
			swapTimes.push(performance.now() - swapStartedAt);

			const rollbackStartedAt = performance.now();
			swapBackFromPrevious(root, "server");
			rollbackTimes.push(performance.now() - rollbackStartedAt);
		}

		const swap = summarizeLatencies(swapTimes);
		const rollback = summarizeLatencies(rollbackTimes);
		printTable(
			`Update swap/rollback (${ROUNDS} rounds, ${FILES_PER_DIR} files per tree)`,
			["phase", "p50", "p95", "max"],
			[
				["swap in", `${swap.p50Ms.toFixed(3)}ms`, `${swap.p95Ms.toFixed(3)}ms`, `${swap.maxMs.toFixed(3)}ms`],
				["rollback", `${rollback.p50Ms.toFixed(3)}ms`, `${rollback.p95Ms.toFixed(3)}ms`, `${rollback.maxMs.toFixed(3)}ms`],
			],
		);

		return {
			ok: true,
			data: {
				metrics: {
					"update swap p50 ms": metric(swap.p50Ms, false),
					"update swap p95 ms": metric(swap.p95Ms, false),
					"update rollback p50 ms": metric(rollback.p50Ms, false),
					"update rollback p95 ms": metric(rollback.p95Ms, false),
				},
			},
		};
	} finally {
		removeTreeSync(root);
	}
});
