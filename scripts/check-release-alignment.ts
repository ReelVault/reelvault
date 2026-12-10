#!/usr/bin/env bun
/**
 * Release-time version alignment gate. The release workflow runs it before the
 * build, on the checked-out tag. It reads files only (no network), exits
 * non-zero on drift and never rewrites a version.
 *
 * For a release X.Y.Z the rules are:
 * - package.json `version` is X.Y.Z;
 * - `API_CONTRACT_VERSION` (src/config/version.constants.ts) is X.Y.0;
 * - the `@reelvault/sdk` dependency is `^X.Y.<patch>`, any patch of the release's minor line, so an SDK patch fix (1.6.1 for server 1.6.0) does not block the release.
 *
 * Usage: bun scripts/check-release-alignment.ts <X.Y.Z> [--root <dir>]
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SDK_PACKAGE = "@reelvault/sdk";
const RELEASE_PATTERN = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;
const SDK_PIN_PATTERN = /^\^(\d+)\.(\d+)\.(\d+)$/;
const LEADING_V_PATTERN = /^v/;

export interface AlignmentProblem {
	check: string;
	message: string;
}

interface PackageManifest {
	version: unknown;
	dependencies: Record<string, unknown> | undefined;
}

/** The contract a release targets: `major.minor.0` of its minor line. Null when the value is not a release version. */
export function contractForRelease(release: string): string | null {
	const match = RELEASE_PATTERN.exec(release);
	const major = match?.[1];
	const minor = match?.[2];
	if (major === undefined || minor === undefined) return null;

	return `${major}.${minor}.0`;
}

/**
 * True for a caret pin on the contract's minor line (`^1.6.<patch>` for contract `1.6.0`): the patch part may
 * differ from the release's, so an SDK patch released after the server's own patch of the line still aligns.
 */
export function isSdkPinAligned(sdk: unknown, contract: string): boolean {
	if (typeof sdk !== "string") return false;

	const pin = SDK_PIN_PATTERN.exec(sdk);
	const [contractMajor, contractMinor] = contract.split(".");
	if (pin?.[1] === undefined || pin[2] === undefined) return false;

	return pin[1] === contractMajor && pin[2] === contractMinor;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : JSON.stringify(error);
}

/** Renders a value read from a file for a message: strings as they are, anything else as JSON, a missing value as `missing`. */
function describeValue(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "missing";

	return JSON.stringify(value);
}

async function readManifest(root: string): Promise<PackageManifest> {
	const parsed: unknown = await Bun.file(resolve(root, "package.json")).json();
	if (!isRecord(parsed)) throw new Error("package.json is not a JSON object");

	const dependencies = isRecord(parsed.dependencies) ? parsed.dependencies : undefined;

	return { version: parsed.version, dependencies };
}

/** Returns every drift found between the checkout at `root` and release `release`. An empty list means aligned. */
export async function checkServerAlignment(root: string, release: string): Promise<AlignmentProblem[]> {
	const contract = contractForRelease(release);
	if (contract === null) return [{ check: "release", message: `"${release}" is not a release version (X.Y.Z)` }];

	const problems: AlignmentProblem[] = [];

	try {
		const manifest = await readManifest(root);
		if (manifest.version !== release) {
			problems.push({
				check: "package version",
				message: `package.json has version ${describeValue(manifest.version)}, the release is ${release}`,
			});
		}

		const sdk = manifest.dependencies?.[SDK_PACKAGE];
		if (!isSdkPinAligned(sdk, contract)) {
			const [major = "0", minor = "0"] = contract.split(".");
			problems.push({
				check: "sdk pin",
				message: `${SDK_PACKAGE} is ${describeValue(sdk)} in package.json, release ${release} needs ^${major}.${minor}.x`,
			});
		}
	} catch (error) {
		problems.push({ check: "package.json", message: `cannot read package.json: ${describeError(error)}` });
	}

	try {
		const loaded: unknown = await import(pathToFileURL(resolve(root, "src/config/version.constants.ts")).href);
		const apiContract = isRecord(loaded) ? loaded.API_CONTRACT_VERSION : undefined;
		if (apiContract !== contract) {
			problems.push({
				check: "api contract",
				message: `API_CONTRACT_VERSION is ${describeValue(apiContract)}, release ${release} needs ${contract}`,
			});
		}
	} catch (error) {
		problems.push({ check: "api contract", message: `cannot load src/config/version.constants.ts: ${describeError(error)}` });
	}

	return problems;
}

interface CliArgs {
	release: string;
	root: string;
}

function parseArgs(args: string[]): CliArgs | string {
	let release: string | undefined;
	let root = resolve(import.meta.dir, "..");

	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (arg === "--root") {
			const value = args[index + 1];
			if (!value) return "--root needs a directory";
			root = resolve(value);
			index++;
		} else if (arg.startsWith("-")) {
			return `unknown option: ${arg}`;
		} else if (release === undefined) {
			release = arg.replace(LEADING_V_PATTERN, "");
		} else {
			return `unexpected argument: ${arg}`;
		}
	}

	if (!release) return "missing release version, e.g. bun scripts/check-release-alignment.ts 1.5.1";
	return { release, root };
}

async function main(): Promise<0 | 1 | 2> {
	const parsed = parseArgs(Bun.argv.slice(2));
	if (typeof parsed === "string") {
		console.error(`error: ${parsed}`);
		return 2;
	}

	const contract = contractForRelease(parsed.release);
	if (contract === null) {
		console.error(`error: "${parsed.release}" is not a release version (X.Y.Z)`);
		return 2;
	}

	const problems = await checkServerAlignment(parsed.root, parsed.release);
	if (problems.length > 0) {
		console.error(`release alignment failed for ${parsed.release} (${parsed.root}):`);
		for (const problem of problems) console.error(`  - [${problem.check}] ${problem.message}`);
		return 1;
	}

	const [major = "0", minor = "0"] = contract.split(".");
	console.log(`release alignment OK: ${parsed.release} -> API contract ${contract}, ${SDK_PACKAGE} ^${major}.${minor}.x`);
	return 0;
}

if (import.meta.main) {
	process.exit(await main());
}
