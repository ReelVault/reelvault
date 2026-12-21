/**
 * `bun run lint blocking` — reports synchronous calls in `src/` that hold the JavaScript thread for as long
 * as the data is big: whole-file reads and writes, directory listings, child processes and compression.
 * While one runs nothing else answers, so a request, a heartbeat or a playback segment waits behind it.
 * Single-syscall helpers (`existsSync`, `statSync`, `mkdirSync`, `chmodSync`) are not reported.
 *
 * A call that is safe states why, on its own line or on the line above:
 *
 *   // blocks: ok — <why the input is small or the call runs only at start-up>
 *
 * A file whose synchronous calls are safe throughout carries one marker in its header:
 *
 *   // blocks: ok-file — <why>
 *
 * A marker without a reason explains nothing.
 *
 * Aliases of the listed calls are reported too: an import renamed with `as`, a
 * destructured rename, or a plain assignment (`const rf = readFileSync`) makes
 * calls through the alias findings like calls through the name. Detection is
 * per line and direct — an alias routed through a parameter or a function
 * return is not seen.
 */

import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { collectTypeScriptFiles } from "./source-files.script";

const ROOT = join(import.meta.dir, "..", "..");
const SOURCE_ROOT = join(ROOT, "src");
const BLOCKING_NAMES = [
	"readFileSync",
	"writeFileSync",
	"appendFileSync",
	"copyFileSync",
	"cpSync",
	"readdirSync",
	"execSync",
	"execFileSync",
	"spawnSync",
	"gzipSync",
	"gunzipSync",
	"deflateSync",
	"inflateSync",
	"brotliCompressSync",
	"brotliDecompressSync",
	"zstdCompressSync",
	"zstdDecompressSync",
	"zipSync",
	"unzipSync",
	"rmSync",
	"removeTreeSync",
] as const;
const IDENTIFIER = "[A-Za-z_$][A-Za-z0-9_$]*";
const IMPORT_ALIAS = new RegExp(`\\b(${BLOCKING_NAMES.join("|")})\\s+as\\s+(${IDENTIFIER})\\b`, "g");
const DESTRUCTURE_DECLARATION = /\b(?:const|let|var)\s*\{([^}]*)\}/;
const DESTRUCTURE_ENTRY = new RegExp(`^(${BLOCKING_NAMES.join("|")})\\s*:\\s*(${IDENTIFIER})$`);
const ASSIGNMENT = new RegExp(`(?<![\\w$.])(${IDENTIFIER})\\s*=(?![=>])\\s*(${IDENTIFIER})\\b`, "g");
const MARKER = /\/\/\s*blocks:\s*(ok-file|ok)\b\s*[—–-]\s*(\S.*)$/;
const COMMENT_LINE = /^\s*(?:\/\/|\*|\/\*)/;

interface Finding {
	file: string;
	line: number;
	text: string;
}

/** The `ok-file` marker counts only in the file header: the leading comment block, before the first code line. */
function hasFileHeaderMarker(lines: string[]): boolean {
	for (const line of lines) {
		if (line.trim().length === 0) continue;
		if (!COMMENT_LINE.test(line)) return false;
		if (MARKER.exec(line)?.[1] === "ok-file") return true;
	}

	return false;
}

/**
 * Every local name bound to a blocking call in this file: the names themselves
 * plus import renames, destructured renames and plain assignments (including
 * alias-of-alias chains, resolved by repeating the assignment pass).
 */
function collectRenamedImports(lines: string[], known: Set<string>): void {
	for (const line of lines) {
		for (const match of line.matchAll(IMPORT_ALIAS)) {
			const alias = match[2];
			if (alias) known.add(alias);
		}
		const destructure = DESTRUCTURE_DECLARATION.exec(line)?.[1];
		if (destructure) {
			for (const entry of destructure.split(",")) {
				const renamed = DESTRUCTURE_ENTRY.exec(entry.trim())?.[2];
				if (renamed) known.add(renamed);
			}
		}
	}
}

function collectAssignmentAliases(lines: string[], known: Set<string>): void {
	let grew = true;
	while (grew) {
		grew = false;
		for (const line of lines) {
			for (const match of line.matchAll(ASSIGNMENT)) {
				const alias = match[1];
				const sourceName = match[2];
				if (alias && sourceName && known.has(sourceName) && !known.has(alias)) {
					known.add(alias);
					grew = true;
				}
			}
		}
	}
}

function collectBlockingNames(lines: string[]): Set<string> {
	const known = new Set<string>(BLOCKING_NAMES);
	collectRenamedImports(lines, known);
	collectAssignmentAliases(lines, known);

	return known;
}

export function findingsOf(file: string, source: string): Finding[] {
	const lines = source.split("\n");
	if (hasFileHeaderMarker(lines)) return [];

	const blockingCall = new RegExp(`\\b(?:${[...collectBlockingNames(lines)].join("|")})\\s*\\(`);
	const findings: Finding[] = [];
	for (const [index, line] of lines.entries()) {
		if (COMMENT_LINE.test(line) || !blockingCall.test(line)) continue;
		const explained = MARKER.test(line) || MARKER.test(lines[index - 1] ?? "");
		if (!explained) findings.push({ file, line: index + 1, text: line.trim() });
	}

	return findings;
}

if (import.meta.main) {
	const files = await collectTypeScriptFiles(SOURCE_ROOT, { excludeSuffixes: [".test.ts", ".test.tsx", ".d.ts"] });
	const findings: Finding[] = [];
	for (const path of files) findings.push(...findingsOf(relative(ROOT, path), await readFile(path, "utf8")));

	if (findings.length > 0) {
		console.error("blocking: synchronous calls that hold the event loop for as long as the data is big");
		for (const finding of findings) console.error(`  ${finding.file}:${finding.line}  ${finding.text}`);
		console.error(
			"\nUse the async form (node:fs/promises, Bun.file, Bun.spawn, gzip from node:zlib), or explain why the input is small with\n`// blocks: ok — <reason>` above the call (`// blocks: ok-file — <reason>` for a whole file).",
		);
		process.exit(1);
	}

	console.log(`blocking: ${files.length} files, no unexplained blocking calls`);
}
