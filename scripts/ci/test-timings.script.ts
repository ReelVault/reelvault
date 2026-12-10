/**
 * `bun scripts/ci/test-timings.script.ts <merge|verify> ...` keeps the per-file timings that
 * balance the CI test shards honest.
 *
 * - `merge <out.json> <shard.json...>`: each shard writes only the files it ran, so the union is
 *   the next run's balance input.
 * - `heaviest <target.json> <other.json...>`: keeps the larger weight per file, so a stale cache
 *   can never make the plan underestimate a file.
 * - `seed <timings.json>`: gives every test file without a recorded time the heaviest recorded one,
 *   so the plan spreads a new file instead of piling it onto one shard.
 * - `verify <timings.json> [--partial]`: proves the shards together ran every test file, and
 *   nothing else. With `--partial` (a pull request, where the diff selects the tests) only the
 *   "nothing else" half is checked: a selected run may leave files out, but never invent one.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");

export interface TimingsFile {
	version: 1;
	files: Record<string, number>;
}

export interface TimingsDrift {
	missing: string[];
	extra: string[];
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

/** Every test file the suite discovers from the repository root. */
export function allTestFiles(root: string): Set<string> {
	const files = new Set<string>();
	for (const file of new Bun.Glob("**/*.test.ts").scanSync({ cwd: root })) {
		if (file.startsWith("node_modules/") || file.startsWith("dist/") || file.startsWith(".agents/")) continue;
		files.add(file);
	}

	return files;
}

export interface MergedTimings {
	timings: TimingsFile;
	/** Files timed by more than one shard: a shard ran another shard's file. */
	duplicates: string[];
}

/**
 * The weights move halfway toward the new measurement, so one noisy run cannot swing the plan.
 * A file no shard measured is dropped: the record describes the suite as it is now.
 *
 * `join` is for shards whose plan is disjoint by construction (plan-shards.script.ts): bun writes
 * each shard's file with the whole record it read, so the same file appears in every shard's file.
 * Taking the largest value is exact there, and the union check still proves the coverage.
 */
export function mergeTimings(inputs: readonly TimingsFile[], previous?: TimingsFile, joinOverlap = false): MergedTimings {
	const files: Record<string, number> = {};
	const duplicates: string[] = [];
	for (const input of inputs) {
		for (const [file, duration] of Object.entries(input.files)) {
			if (joinOverlap && file in files) {
				files[file] = Math.max(files[file] ?? 0, duration);
				continue;
			}
			if (file in files) duplicates.push(file);
			const before = previous?.files[file];
			files[file] = before === undefined ? duration : Math.round((before + duration) / 2);
		}
	}

	return { timings: { version: 1, files }, duplicates };
}

/**
 * The heavier weight of two records, per file. The committed record and the cache
 * can disagree (the cache may predate a change); the plan must never underestimate
 * a file, so it takes the larger of the two.
 */
export function heaviestTimings(records: readonly TimingsFile[]): TimingsFile {
	const files: Record<string, number> = {};
	for (const record of records) {
		for (const [file, duration] of Object.entries(record.files)) {
			files[file] = Math.max(files[file] ?? 0, duration);
		}
	}

	return { version: 1, files };
}

/**
 * A test file with no recorded time looks free to the shard plan and lands on one
 * shard. It gets the heaviest recorded time instead: the plan spreads it, and the
 * halfway merge below brings it down to its real cost over the next runs.
 */
export function seedTimings(timings: TimingsFile, expected: ReadonlySet<string>): TimingsFile {
	const weights = Object.values(timings.files);
	const fallback = weights.length > 0 ? Math.max(...weights) : 0;
	const files: Record<string, number> = { ...timings.files };
	for (const file of expected) {
		if (!(file in files)) files[file] = fallback;
	}

	return { version: 1, files };
}

export function timingsDrift(timings: TimingsFile, expected: ReadonlySet<string>): TimingsDrift {
	const timed = new Set(Object.keys(timings.files));

	return {
		missing: [...expected].filter((file) => !timed.has(file)),
		extra: [...timed].filter((file) => !expected.has(file)),
	};
}

/** A partial (pull request) run may leave files out; it may never report a file the suite does not have. */
export function verifyDrift(drift: TimingsDrift, partial: boolean): TimingsDrift {
	return { missing: partial ? [] : drift.missing, extra: drift.extra };
}

if (import.meta.main) {
	const [mode, target, ...rest] = process.argv.slice(2);
	if (mode === "merge" && target) {
		const previous = existsSync(target) ? readTimings(target) : undefined;
		const inputs = rest.filter((path) => path !== "--join");
		const merged = mergeTimings(
			inputs.map((path) => readTimings(path)),
			previous,
			rest.includes("--join"),
		);
		if (merged.duplicates.length > 0) {
			for (const file of merged.duplicates) console.error(`timed by more than one shard: ${file}`);
			process.exit(1);
		}
		await Bun.write(target, `${JSON.stringify(merged.timings, null, "\t")}\n`);
		console.log(`merged ${inputs.length} shard file(s) into ${target}: ${Object.keys(merged.timings.files).length} test files`);
	} else if (mode === "heaviest" && target) {
		const heaviest = heaviestTimings([readTimings(target), ...rest.map((path) => readTimings(path))]);
		await Bun.write(target, `${JSON.stringify(heaviest, null, "\t")}\n`);
		console.log(`kept the heaviest weight of ${rest.length + 1} records in ${target}`);
	} else if (mode === "seed" && target) {
		const seeded = seedTimings(readTimings(target), allTestFiles(ROOT));
		await Bun.write(target, `${JSON.stringify(seeded, null, "\t")}\n`);
		console.log(`seeded ${target}: every test file has a weight`);
	} else if (mode === "verify" && target) {
		const partial = rest.includes("--partial");
		const drift = verifyDrift(timingsDrift(readTimings(target), allTestFiles(ROOT)), partial);
		if (drift.missing.length > 0 || drift.extra.length > 0) {
			for (const file of drift.missing) console.error(`missing from the shards: ${file}`);
			for (const file of drift.extra) console.error(`not a test file anymore: ${file}`);
			process.exit(1);
		}
		if (partial) console.log(`verified: the shards ran only real test files (partial run, ${allTestFiles(ROOT).size} exist)`);
		else console.log(`verified: the shards ran all ${allTestFiles(ROOT).size} test files, and nothing else`);
	} else {
		console.error(
			"usage: test-timings.script.ts <merge <out.json> <shard.json...>|heaviest <target.json> <other.json...>|seed <timings.json>|verify <timings.json> [--partial]>",
		);
		process.exit(2);
	}
}
