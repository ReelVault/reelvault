#!/usr/bin/env bun
/**
 * Elysia patch gate. Bun applies a `patchedDependencies` patch only when its
 * exact `name@version` key matches the locked version, so a version bump that
 * leaves the key behind installs unpatched Elysia without any error. This
 * check fails on that drift instead: every patchedDependencies key must match
 * the version locked in bun.lock, every patch file must exist, and (unless
 * `--source-only` is given) the installed Elysia must carry the patch markers
 * in every patched build (schema and compose, ESM and CJS). It reads files only
 * and never rewrites anything.
 *
 * Usage: bun scripts/check-elysia-patch.ts [--root <dir>] [--source-only]
 */
import { resolve } from "node:path";

const ELYSIA_PACKAGE = "elysia";
/**
 * Every build the patch touches: both module formats of each patched file, with
 * the markers unique to the patch hunk that must survive in it.
 */
const PATCHED_BUILDS = [
	{
		files: ["dist/schema.mjs", "dist/schema.js"],
		markers: ['expectedProperty === "default"', 'expectedProperty !== "default"'],
	},
	{
		files: ["dist/compose.mjs", "dist/compose.js"],
		markers: [
			'r.method==="HEAD"&&!router.find("HEAD",p)',
			"_res.status<200||_res.status===204||_res.status===304",
			"_ht.status<200||_ht.status===204||_ht.status===304",
		],
	},
] as const;

export interface ElysiaPatchProblem {
	check: string;
	message: string;
}

export interface ElysiaPatchOptions {
	sourceOnly?: boolean | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : JSON.stringify(error);
}

/** Splits a patchedDependencies key into name and version at the last `@`, so scoped names stay intact. */
function parsePatchKey(key: string): { name: string; version: string } | null {
	const at = key.lastIndexOf("@");
	if (at <= 0 || at === key.length - 1) return null;

	return { name: key.slice(0, at), version: key.slice(at + 1) };
}

function escapeRegExp(value: string): string {
	return value.replaceAll(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`);
}

/** The version bun.lock's packages section locks for `name`, or undefined when the lockfile has no such entry. */
function lockedVersion(lockText: string, name: string): string | undefined {
	const escaped = escapeRegExp(name);

	return new RegExp(`"${escaped}": \\["${escaped}@([^"]+)"`).exec(lockText)?.[1];
}

async function readPatchedDependencies(root: string): Promise<Record<string, unknown>> {
	const parsed: unknown = await Bun.file(resolve(root, "package.json")).json();
	if (!isRecord(parsed)) throw new Error("package.json is not a JSON object");
	if (parsed.patchedDependencies === undefined) return {};
	if (!isRecord(parsed.patchedDependencies)) throw new Error("package.json patchedDependencies is not an object");

	return parsed.patchedDependencies;
}

type PatchEntries = Array<[string, unknown]>;

async function checkPatchFiles(root: string, entries: PatchEntries): Promise<ElysiaPatchProblem[]> {
	const problems: ElysiaPatchProblem[] = [];

	const existence = await Promise.all(
		entries.map(async ([key, patchPath]) => {
			if (parsePatchKey(key) === null) {
				return { check: "patch key", message: `"${key}" is not a name@version patch key` };
			}
			if (typeof patchPath !== "string" || patchPath.length === 0) {
				return { check: "patch file", message: `patchedDependencies entry ${key} has no patch file path` };
			}

			const exists = await Bun.file(resolve(root, patchPath)).exists();
			if (!exists) {
				return { check: "patch file", message: `patchedDependencies entry ${key} points at ${patchPath}, which does not exist` };
			}

			return null;
		}),
	);
	for (const problem of existence) {
		if (problem !== null) problems.push(problem);
	}

	return problems;
}

function checkPatchKeys(entries: PatchEntries, lockText: string | undefined): ElysiaPatchProblem[] {
	const problems: ElysiaPatchProblem[] = [];

	for (const [key] of entries) {
		const parsedKey = parsePatchKey(key);
		if (parsedKey === null) continue;

		const locked = lockText === undefined ? undefined : lockedVersion(lockText, parsedKey.name);
		if (lockText !== undefined && locked === undefined) {
			problems.push({ check: "locked version", message: `bun.lock has no packages entry for ${parsedKey.name}` });
		} else if (locked !== undefined && locked !== parsedKey.version) {
			problems.push({
				check: "patch key",
				message: `${key} does not match the locked ${parsedKey.name}@${locked} in bun.lock; Bun would not apply this patch`,
			});
		}
	}

	return problems;
}

async function checkInstalledPatch(root: string, elysiaKey: string): Promise<ElysiaPatchProblem[]> {
	const problems: ElysiaPatchProblem[] = [];
	const parsedKey = parsePatchKey(elysiaKey);
	const installedRoot = resolve(root, "node_modules/elysia");

	let installedVersion: unknown;
	try {
		const installed: unknown = await Bun.file(resolve(installedRoot, "package.json")).json();
		installedVersion = isRecord(installed) ? installed.version : undefined;
	} catch (error) {
		problems.push({ check: "installed elysia", message: `cannot read installed elysia: ${describeError(error)}` });
	}
	if (installedVersion !== undefined && parsedKey !== null && installedVersion !== parsedKey.version) {
		problems.push({
			check: "installed version",
			message: `installed elysia is ${JSON.stringify(installedVersion)}, the patch key is ${elysiaKey}`,
		});
	}

	const builds = await Promise.all(
		PATCHED_BUILDS.flatMap((build) =>
			build.files.map(async (file) => ({
				file,
				markers: build.markers,
				text: await Bun.file(resolve(installedRoot, file))
					.text()
					.catch(() => null),
			})),
		),
	);
	for (const { file, markers, text } of builds) {
		if (text === null) {
			problems.push({ check: "patch marker", message: `node_modules/elysia/${file} does not exist` });
			continue;
		}
		for (const marker of markers) {
			if (!text.includes(marker)) {
				problems.push({
					check: "patch marker",
					message: `node_modules/elysia/${file} does not contain the patch marker '${marker}'; the elysia patch is not applied`,
				});
			}
		}
	}

	return problems;
}

/** Returns every drift found between package.json, bun.lock, the patch files and (unless source-only) the installed Elysia. Empty means the patch is pinned and applied. */
export async function checkElysiaPatch(root: string, options?: ElysiaPatchOptions): Promise<ElysiaPatchProblem[]> {
	const problems: ElysiaPatchProblem[] = [];

	let patchedDependencies: Record<string, unknown> | undefined;
	try {
		patchedDependencies = await readPatchedDependencies(root);
	} catch (error) {
		problems.push({ check: "package.json", message: `cannot read package.json: ${describeError(error)}` });
	}

	let lockText: string | undefined;
	try {
		lockText = await Bun.file(resolve(root, "bun.lock")).text();
	} catch (error) {
		problems.push({ check: "bun.lock", message: `cannot read bun.lock: ${describeError(error)}` });
	}

	const entries: PatchEntries = patchedDependencies === undefined ? [] : Object.entries(patchedDependencies);
	const elysiaEntry = entries.find(([key]) => parsePatchKey(key)?.name === ELYSIA_PACKAGE);
	if (patchedDependencies !== undefined && elysiaEntry === undefined) {
		problems.push({
			check: "patchedDependencies",
			message: "package.json declares no elysia patch; pin the elysia patch to the locked version",
		});
	}

	problems.push(...(await checkPatchFiles(root, entries)));
	problems.push(...checkPatchKeys(entries, lockText));
	if (options?.sourceOnly !== true && elysiaEntry !== undefined) {
		problems.push(...(await checkInstalledPatch(root, elysiaEntry[0])));
	}

	return problems;
}

interface CliArgs {
	root: string;
	sourceOnly: boolean;
}

function parseArgs(args: string[]): CliArgs | string {
	let root = resolve(import.meta.dir, "..");
	let sourceOnly = false;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (arg === "--root") {
			const value = args[index + 1];
			if (!value) return "--root needs a directory";
			root = resolve(value);
			index++;
		} else if (arg === "--source-only") {
			sourceOnly = true;
		} else {
			return `unknown option: ${arg}`;
		}
	}

	return { root, sourceOnly };
}

async function main(): Promise<0 | 1 | 2> {
	const parsed = parseArgs(Bun.argv.slice(2));
	if (typeof parsed === "string") {
		console.error(`error: ${parsed}`);
		return 2;
	}

	const problems = await checkElysiaPatch(parsed.root, { sourceOnly: parsed.sourceOnly });
	if (problems.length > 0) {
		console.error(`elysia patch check failed (${parsed.root}):`);
		for (const problem of problems) console.error(`  - [${problem.check}] ${problem.message}`);
		return 1;
	}

	if (parsed.sourceOnly) {
		console.log("elysia patch source OK: patchedDependencies match bun.lock and every patch file exists");
	} else {
		console.log("elysia patch OK: installed elysia carries the patch markers in every patched build");
	}
	return 0;
}

if (import.meta.main) {
	process.exit(await main());
}
