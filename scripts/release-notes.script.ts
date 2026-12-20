#!/usr/bin/env bun
/**
 * Extracts the CHANGELOG section for one release (`# v<version>` up to the next
 * `# v...` heading) for `gh release create --notes-file`. Exit codes: 0 found
 * and written (or printed), 1 no matching section (caller may fall back to
 * generated notes), 2 usage/read error.
 *
 * Usage: bun scripts/release-notes.script.ts <version> [--output <file>] [--root <dir>]
 */
import { resolve } from "node:path";

const HEADING_PREFIX = "# v";
const LEADING_V_PATTERN = /^v/;
const LINE_BREAK_PATTERN = /\r?\n/;

/** Returns the trimmed body under `# v<version>`, or null when there is no such non-empty section. */
export function extractReleaseNotes(changelog: string, version: string): string | null {
	const normalizedVersion = version.replace(LEADING_V_PATTERN, "");
	const lines = changelog.split(LINE_BREAK_PATTERN);
	const heading = `${HEADING_PREFIX}${normalizedVersion}`;
	const start = lines.findIndex((line) => line.trim() === heading);
	if (start === -1) return null;

	let end = lines.length;
	for (let index = start + 1; index < lines.length; index++) {
		if (lines[index]?.startsWith(HEADING_PREFIX) === true) {
			end = index;
			break;
		}
	}

	const body = lines
		.slice(start + 1, end)
		.join("\n")
		.trim();

	return body.length > 0 ? `${body}\n` : null;
}

interface CliArgs {
	version: string;
	output: string | undefined;
	root: string;
}

function parseArgs(args: string[]): CliArgs | string {
	let version: string | undefined;
	let output: string | undefined;
	let root = resolve(import.meta.dir, "..");

	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (arg === "--output") {
			const value = args[index + 1];
			if (!value) return "--output needs a file";
			output = value;
			index++;
		} else if (arg === "--root") {
			const value = args[index + 1];
			if (!value) return "--root needs a directory";
			root = resolve(value);
			index++;
		} else if (arg.startsWith("-")) {
			return `unknown option: ${arg}`;
		} else if (version === undefined) {
			version = arg;
		} else {
			return `unexpected argument: ${arg}`;
		}
	}

	if (!version) return "missing release version, e.g. bun scripts/release-notes.script.ts 1.7.0";

	return { version, output, root };
}

async function main(): Promise<0 | 1 | 2> {
	const parsed = parseArgs(Bun.argv.slice(2));
	if (typeof parsed === "string") {
		console.error(`error: ${parsed}`);
		return 2;
	}

	let changelog: string;
	try {
		changelog = await Bun.file(resolve(parsed.root, "CHANGELOG.md")).text();
	} catch (error) {
		console.error(`error: cannot read CHANGELOG.md: ${error instanceof Error ? error.message : String(error)}`);
		return 2;
	}

	const notes = extractReleaseNotes(changelog, parsed.version);
	if (notes === null) {
		console.error(`No CHANGELOG section for v${parsed.version.replace(LEADING_V_PATTERN, "")}`);
		return 1;
	}

	if (parsed.output) await Bun.write(parsed.output, notes);
	else process.stdout.write(notes);

	return 0;
}

if (import.meta.main) process.exitCode = await main();
