/**
 * `bun scripts/ci/plan-shards.ts <timings.json> <shard> <shards> <out.txt>` writes the test files
 * for one shard, filled by recorded time: longest first, each onto the lightest shard.
 *
 * bun's own `--shard` with `--timings` does not produce that balance (measured: 15 to 94 files per
 * shard on one record, against 50-52 for this greedy fill), so the plan is computed here and the
 * shard runs exactly the files it lists. The timings still go to bun for slowest-first ordering
 * inside the shard, and the merged record still proves every file ran.
 */
import { readFileSync, writeFileSync } from "node:fs";

export interface TimingsFile {
	version: 1;
	files: Record<string, number>;
}

/** The files of one shard, longest first onto the lightest shard, ties broken by path. */
export function planShard(timings: TimingsFile, shard: number, shards: number): string[] {
	if (shard < 1 || shard > shards) throw new Error(`shard ${shard} is outside 1..${shards}`);
	const loads = Array.from({ length: shards }, () => 0);
	const assigned: string[][] = Array.from({ length: shards }, () => []);
	const entries = Object.entries(timings.files).toSorted(([pathA, a], [pathB, b]) => b - a || pathA.localeCompare(pathB));
	for (const [file, duration] of entries) {
		let lightest = 0;
		for (let index = 1; index < shards; index++) {
			if (loads[index] < loads[lightest]) lightest = index;
		}
		loads[lightest] += duration;
		assigned[lightest].push(file);
	}

	return assigned[shard - 1];
}

/** The heaviest shard's total time: the wall floor of the whole plan. */
export function planWorst(timings: TimingsFile, shards: number): number {
	let worst = 0;
	for (let shard = 1; shard <= shards; shard++) {
		const total = planShard(timings, shard, shards).reduce((sum, file) => sum + (timings.files[file] ?? 0), 0);
		worst = Math.max(worst, total);
	}

	return worst;
}

function isTimingsFile(value: unknown): value is TimingsFile {
	if (typeof value !== "object" || value === null) return false;
	if (!("version" in value) || value.version !== 1) return false;
	if (!("files" in value) || typeof value.files !== "object" || value.files === null) return false;

	return Object.values(value.files).every((duration) => typeof duration === "number");
}

export function readTimings(path: string): TimingsFile {
	const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!isTimingsFile(parsed)) throw new Error(`${path} is not a timings file (version 1, files)`);

	return parsed;
}

if (import.meta.main) {
	const [timingsPath, shardArg, shardsArg, outPath] = process.argv.slice(2);
	if (!(timingsPath && shardArg && shardsArg && outPath)) {
		console.error("usage: plan-shards.ts <timings.json> <shard> <shards> <out.txt>");
		process.exit(2);
	}
	const timings = readTimings(timingsPath);
	const files = planShard(timings, Number(shardArg), Number(shardsArg));
	writeFileSync(outPath, `${files.join("\n")}\n`);
	const total = files.reduce((sum, file) => sum + (timings.files[file] ?? 0), 0);
	console.log(
		`shard ${shardArg}/${shardsArg}: ${files.length} files, ${total}ms of recorded time (plan worst ${planWorst(timings, Number(shardsArg))}ms)`,
	);
}
