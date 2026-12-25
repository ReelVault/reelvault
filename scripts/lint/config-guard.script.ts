/**
 * `bun run lint guard` — fails when a rule that the project depends on is
 * quietly switched off.
 *
 * The linters can only enforce what their configuration says. AGENTS.md
 * promises a few things that no linter ships a rule for, so they are checked
 * here instead:
 *
 *  - no suppression comments (`oxlint-disable`, `eslint-disable`,
 *    `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`) — a suppressed diagnostic is a hidden
 *    defect, and the fix belongs in the model, not in a comment;
 *  - no environment-gated test skips — a test that cannot run fails loudly;
 *  - no host resource reads outside `system-resources` — CPU and RAM budgets
 *    must have one source;
 *  - no new `ignores` / `ignorePatterns` entries and no knip `ignore` entries
 *    — an ignore list is where dead code goes to hide;
 *  - no `@public` tags — knip reports unused exports, and `@public` would
 *    silence that;
 *  - no literal `excluded.<column>` references in SQL templates — an upsert
 *    that names the proposed row by hand breaks silently when the schema
 *    renames the column, so the reference is built from the schema instead;
 *  - no raw connection SQL template interpolation outside the low-level SQL
 *    owners, and no template interpolation inside `sql.raw(...)` — values go
 *    through bound parameters and identifiers come from schema/constants;
 *  - the TypeScript strictness flags stay on;
 *  - the rules the quality contract depends on keep their severity, in the
 *    root rule map and in every scoped override, across `bunfig.toml` and
 *    `.oxlintrc.json`;
 *  - the local rule plugin stays registered and its rules stay enabled;
 *  - a global `[lint.rules]` entry never shadows a scoped `.oxlintrc.json`
 *    override (the global entry wins, measured in Bun 1.5.0);
 *  - `src/repositories` stays organized by domain: no loose files in its root,
 *    one folder per documented domain, nothing nested deeper than the agreed shape.
 */

import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { isRecord } from "@/utils/types/type.utils";

import { collectTypeScriptFiles, collectTypeScriptFilesSync } from "./source-files.script";

/** The directories the guards apply to. */
const GUARDED_ROOTS = ["src", "tests", "scripts", "packages"] as const;

/** Files and directories that are never scanned. */
const SKIPPED_FILES = new Set(["routeTree.gen.ts"]);
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "build"]);

/**
 * The guard names the markers it looks for, so it would flag its own
 * documentation. It is the only file that is exempt.
 */
const GUARD_SCRIPT_PATH = "scripts/lint/config-guard.script.ts";

/** Comment markers that silence a diagnostic. */
const SUPPRESSION_PATTERNS = [
	{ marker: "oxlint-disable", label: "oxlint-disable" },
	{ marker: "eslint-disable", label: "eslint-disable" },
	{ marker: "@ts-ignore", label: "@ts-ignore" },
	{ marker: "@ts-expect-error", label: "@ts-expect-error" },
	{ marker: "@ts-nocheck", label: "@ts-nocheck" },
] as const;

/**
 * A test that is skipped by a runtime condition never protects anything.
 * The linter's skip rules cover the static forms; this one covers the
 * dynamic form, which no linter ships a rule for.
 */
const CONDITIONAL_TEST_SKIP = /\b(?:test|it|describe)\.skipIf\s*\(/;

const ALLOWED_OXLINT_IGNORES = new Set(["dist", "build", "node_modules", ".agents", "**/routeTree.gen.ts", "**/*.gen.ts"]);

/** TypeScript flags that must stay on for the code to mean what it says. */
const REQUIRED_TSCONFIG_FLAGS = [
	"strict",
	"exactOptionalPropertyTypes",
	"noUncheckedIndexedAccess",
	"noImplicitReturns",
	"noFallthroughCasesInSwitch",
	"noImplicitOverride",
	"verbatimModuleSyntax",
	"isolatedModules",
] as const;

/** TypeScript flags that must stay off — unreachable code is a defect, not a warning. */
const FORBIDDEN_TSCONFIG_FLAGS = ["allowUnreachableCode", "allowUnusedLabels"] as const;

/**
 * Host resource reads. CPU and RAM budgets are derived from
 * `system-resources.service`, never from a second, disagreeing source.
 * `tmpdir` and `homedir` are plain paths and stay allowed.
 */
const HOST_RESOURCE_FUNCTIONS: ReadonlySet<string> = new Set(["cpus", "totalmem", "freemem", "loadavg", "availableParallelism"]);

/**
 * The only files allowed to read the host directly. The benchmark harness
 * measures the host, so its environment fingerprint may ask about its size.
 */
const HOST_RESOURCE_READERS = [
	"src/config/system-resources/",
	"src/system/resource-allocator/",
	"scripts/benchmark.script.ts",
	"scripts/benchmarks/",
	"packages/benchkit/src/environment.utils.ts",
] as const;

/**
 * Named imports from the `os` module — the aliased form is included. Matched
 * against the whole file: the formatter wraps a long named list across lines, and a
 * per-line scan never sees the `from "node:os"` closing such an import.
 */
const OS_NAMED_IMPORT = /\bimport\s*\{([\s\S]*?)\}\s*from\s*"(?:node:)?os"/g;

/** A default or namespace import of the `os` module — the whole module is in scope. */
const OS_WHOLE_MODULE_IMPORT = /\bimport\s+(?:\*\s+as\s+[\w$]+|[\w$]+)\s+from\s*"(?:node:)?os"/;

/** A dynamic `require("node:os")` or `await import("node:os")`. */
const OS_DYNAMIC_IMPORT = /\b(?:require|import)\s*\(\s*"(?:node:)?os"\s*\)/;

/** The `as` in an aliased import — `cpus as c` names the same function. */
const IMPORT_ALIAS_SEPARATOR = /\s+as\s+/;

/**
 * The domains under `src/repositories`. A repository lives in the folder of the
 * domain that owns its tables, and a new domain is a deliberate decision: it is
 * added here, in the ADR and in `docs/architecture.md` together.
 */
const REPOSITORY_DOMAINS = [
	"admin",
	"artifacts",
	"auth",
	"catalog",
	"downloads",
	"images",
	"libraries",
	"media",
	"notifications",
	"playback",
	"playlists",
	"plugins",
	"shared",
	"subtitles",
	"trickplay",
	"updates",
	"users",
	"workers",
] as const;

const REPOSITORIES_ROOT = "src/repositories";

/** `src/repositories/<domain>/<subdomain>/<file>` is the deepest allowed shape. */
const MAX_REPOSITORY_DEPTH = 5;

/** The project's own ESLint plugin: the readability rules no shipped rule covers. */
const LOCAL_RULE_PLUGIN = "./scripts/lint/local-rules.plugin.ts";

/** A lint severity, from the weakest to the strongest. */
type Severity = "off" | "warn" | "error";

/**
 * A rule the project's quality contract depends on.
 *
 * The severity is the weakest level the rule may have anywhere it is
 * configured. The relaxation names the one reason a scoped override may
 * switch it off; a rule without one may never be switched off anywhere.
 */
interface RuleContract {
	/** The rule id as the configuration writes it (`group/rule`). */
	id: string;
	/** The weakest severity the rule may have where it is configured. */
	severity: Severity;
	/** The reason a scoped override may switch the rule off. */
	relaxation?: string;
}

/** The severity order — a weaker severity than the contract is a violation. */
const SEVERITY_RANK: Record<Severity, number> = { off: 0, warn: 1, error: 2 };

/** The severity names a linter configuration may use. */
const SEVERITIES: ReadonlySet<string> = new Set(["off", "warn", "error"]);

/** Whether a string is one of the severities a linter configuration may use. */
function isSeverity(value: string): value is Severity {
	return SEVERITIES.has(value);
}

/** A severity read from a configuration, or undefined when it is not one. */
function toSeverity(value: unknown): Severity | undefined {
	if (typeof value !== "string") return undefined;
	return isSeverity(value) ? value : undefined;
}

/**
 * Rules configured in `bunfig.toml` (`[lint.rules]`): the local plugin rules and
 * the ported Biome rules that Bun ships natively.
 *
 * The three "warn" local rules are a temporary ceiling, not the target: the Grit
 * originals under-matched, so a faithful port surfaced pre-existing findings
 * (47 long ternaries, 40 files over 500 lines, one `Promise.all` in a
 * transaction-typed function, one else-if chain). Raise each to "error" once its
 * findings are burned down.
 */
const BUNFIG_RULE_CONTRACTS: RuleContract[] = [
	{ id: "reelvault/detach-provider-call", severity: "error" },
	{ id: "reelvault/else-if-chain", severity: "warn" },
	{ id: "reelvault/long-ternary", severity: "warn" },
	{ id: "reelvault/no-lost-error-cause", severity: "error" },
	{ id: "reelvault/no-namespace-object", severity: "error" },
	{ id: "reelvault/no-promise-all-in-transaction", severity: "warn" },
	{ id: "reelvault/no-todo-test", severity: "error" },
	{ id: "no-barrel-file", severity: "error" },
	{ id: "no-static-only-class", severity: "error" },
	{ id: "no-unused-private-class-members", severity: "error" },
	{ id: "no-useless-switch-case", severity: "error" },
	{ id: "no-void", severity: "error" },
];

const OXLINT_RULE_CONTRACTS: RuleContract[] = [
	{ id: "typescript/no-explicit-any", severity: "error", relaxation: "tests reach into untyped fixtures" },
	{ id: "typescript/no-unsafe-type-assertion", severity: "error", relaxation: "tests assert fixture shapes" },
	{ id: "typescript/no-unsafe-assignment", severity: "error", relaxation: "tests assign fixture shapes" },
	{ id: "typescript/no-unsafe-call", severity: "error", relaxation: "tests call untyped fixtures" },
	{ id: "typescript/no-unsafe-argument", severity: "error", relaxation: "tests pass untyped fixtures" },
	{ id: "typescript/no-unsafe-member-access", severity: "error", relaxation: "tests read untyped fixtures" },
	{ id: "typescript/no-unsafe-return", severity: "error", relaxation: "tests return untyped fixtures" },
	{ id: "typescript/no-floating-promises", severity: "error" },
	{ id: "typescript/no-misused-promises", severity: "error" },
	{ id: "typescript/await-thenable", severity: "error", relaxation: "tests await a non-promise on purpose" },
	{ id: "typescript/no-unnecessary-condition", severity: "error", relaxation: "tests assert impossible branches on purpose" },
	{ id: "typescript/switch-exhaustiveness-check", severity: "error" },
	{ id: "typescript/unbound-method", severity: "error", relaxation: "tests spy on methods" },
	{ id: "typescript/array-type", severity: "error" },
	{ id: "typescript/require-array-sort-compare", severity: "error" },
	{ id: "typescript/no-namespace", severity: "error" },
	{ id: "typescript/no-for-in-array", severity: "error" },
	{ id: "eslint/eqeqeq", severity: "error" },
	{ id: "eslint/max-depth", severity: "error" },
	{ id: "eslint/no-negated-condition", severity: "error" },
	{ id: "eslint/preserve-caught-error", severity: "error" },
	{ id: "eslint/no-warning-comments", severity: "error" },
	{ id: "eslint/no-new-wrappers", severity: "error" },
	{ id: "import/no-cycle", severity: "error" },
	{ id: "import/no-duplicates", severity: "error" },
	{ id: "import/no-relative-parent-imports", severity: "error", relaxation: "tests import helpers from the parent folder" },
	{ id: "promise/no-nesting", severity: "error" },
	{ id: "promise/prefer-await-to-then", severity: "error", relaxation: "tests assert on promise rejections" },
	{ id: "unicorn/no-array-for-each", severity: "error" },
	{ id: "unicorn/no-array-reduce", severity: "error" },
	{ id: "unicorn/consistent-function-scoping", severity: "error", relaxation: "tests declare helpers inside the suite" },
	{ id: "unicorn/custom-error-definition", severity: "error" },
	{ id: "node/no-process-env", severity: "error", relaxation: "config and scripts read the environment" },
	{ id: "vitest/no-focused-tests", severity: "error" },
	{ id: "vitest/no-disabled-tests", severity: "error" },
	{ id: "vitest/expect-expect", severity: "error" },
	// Configured in overrides only: these guards the architecture and the file shape.
	{ id: "eslint/no-restricted-imports", severity: "error" },
	{ id: "eslint/no-console", severity: "error" },
	{ id: "eslint/max-lines", severity: "warn" },
];

interface Finding {
	file: string;
	problem: string;
}

/**
 * The problems one file has: suppression comments, `@public` tags and
 * environment-gated test skips.
 *
 * Every line is scanned, not only the ones that look like a comment: a
 * trailing `// oxlint-disable-next-line` on a code line is the most common form, and it
 * is exactly the one a comment-shaped scan would miss.
 */
function scanFileForSuppressions(file: string, content: string): Finding[] {
	const findings: Finding[] = [];

	for (const [index, line] of content.split("\n").entries()) {
		const trimmed = line.trim();
		const location = `${file}:${index + 1}`;

		for (const { marker, label } of SUPPRESSION_PATTERNS) {
			if (trimmed.includes(marker)) {
				findings.push({ file: location, problem: `suppression comment (${label})` });
			}
		}
		if (trimmed.includes("@public")) {
			findings.push({ file: location, problem: "@public tag" });
		}
		if (CONDITIONAL_TEST_SKIP.test(trimmed)) {
			findings.push({ file: location, problem: "environment-gated test skip" });
		}
	}

	return findings;
}

/**
 * The host resource reads one file makes. Named imports are matched against the
 * whole content (an import list may span lines); whole-module and dynamic
 * imports are single-line forms and are checked per line.
 */
/** One template literal, from its opening backtick to the next one. */
const TEMPLATE_LITERAL = /`[^`]*`/g;

/** A hand-written reference to the proposed row of an upsert, inside a template. */
const EXCLUDED_LITERAL_REFERENCE = /excluded\.[A-Za-z_][\w$]*/g;

/**
 * Literal `excluded.<column>` references inside template literals. The one
 * sanctioned form interpolates the schema column's identifier, so after the
 * dot comes `$`, never a letter; a variable named `excluded` outside a
 * template is not a column reference and is not reported.
 */
export function scanFileForExcludedLiterals(file: string, content: string): Finding[] {
	const findings: Finding[] = [];

	for (const template of content.matchAll(TEMPLATE_LITERAL)) {
		for (const reference of template[0].matchAll(EXCLUDED_LITERAL_REFERENCE)) {
			const lineNumber = content.slice(0, template.index + reference.index).split("\n").length;
			findings.push({
				file: `${file}:${lineNumber}`,
				problem: `literal excluded column reference (${reference[0]}) — build it from the schema with excludedColumn()`,
			});
		}
	}

	return findings;
}

/** Raw SQLite call with a template literal first argument (direct `.run/.query/...` on a connection). */
const RAW_SQL_TEMPLATE_CALL =
	/(?:\b(?:db|sqlite|txClient|connection|client|probeSqlite|txSqlite)\b|\.sqlite)\??\.\s*(?:run|query|all|get|exec|prepare)(?:<[^>]*>)?\s*\(\s*`/g;
/** Dynamic interpolation handed straight to `sql.raw` (it bypasses Drizzle's binding). */
const SQL_RAW_TEMPLATE_INTERPOLATION = /sql\.raw\s*\(\s*`[^`]*\$\{/g;

/** Existing low-level SQL owners: schema-derived identifiers and connection pragmas are reviewed there. */
const RAW_SQL_ALLOWED_OWNERS = [
	"src/integrations/drizzle-orm/",
	"src/repositories/admin/database-maintenance.repository.ts",
	"src/repositories/admin/user-adoption/source.reader.ts",
] as const;

function skipsRawSqlScan(file: string): boolean {
	return file.endsWith(".test.ts") || file.endsWith(".spec.ts") || file.endsWith(".fixture.ts") || file.startsWith("scripts/benchmarks/");
}

/** Raw SQL template interpolation and `sql.raw` interpolation outside the sanctioned SQL owners. */
export function scanFileForRawSqlInterpolation(file: string, content: string): Finding[] {
	const findings: Finding[] = [];
	if (skipsRawSqlScan(file)) return findings;
	for (const match of content.matchAll(SQL_RAW_TEMPLATE_INTERPOLATION)) {
		const lineNumber = content.slice(0, match.index).split("\n").length;
		findings.push({
			file: `${file}:${lineNumber}`,
			problem: "sql.raw template interpolation — pass a frozen constant or bound parameter instead",
		});
	}
	if (RAW_SQL_ALLOWED_OWNERS.some((owner) => file === owner || file.startsWith(owner))) return findings;

	for (const match of content.matchAll(RAW_SQL_TEMPLATE_CALL)) {
		if (!match[0].includes("`")) continue;
		const lineNumber = content.slice(0, match.index).split("\n").length;
		findings.push({
			file: `${file}:${lineNumber}`,
			problem: "raw SQL template call — use the Drizzle query builder/sql tag or a bound ? parameter",
		});
	}

	return findings;
}

export function scanFileForHostResources(file: string, content: string): Finding[] {
	const findings: Finding[] = [];

	for (const match of content.matchAll(OS_NAMED_IMPORT)) {
		const lineNumber = content.slice(0, match.index).split("\n").length;
		for (const entry of (match[1] ?? "").split(",")) {
			const name = importedName(entry);
			if (isHostResourceFunction(name)) {
				findings.push({ file: `${file}:${lineNumber}`, problem: `host resource read (${name})` });
			}
		}
	}

	for (const [index, line] of content.split("\n").entries()) {
		if (OS_WHOLE_MODULE_IMPORT.test(line) || OS_DYNAMIC_IMPORT.test(line)) {
			findings.push({ file: `${file}:${index + 1}`, problem: "host resource read (the whole os module)" });
		}
	}

	return findings;
}

/** The imported name without its alias. */
function importedName(entry: string): string {
	const [name] = entry.split(IMPORT_ALIAS_SEPARATOR);
	return (name ?? "").trim();
}

function isHostResourceFunction(name: string): boolean {
	return HOST_RESOURCE_FUNCTIONS.has(name);
}

/** The files that may read the host directly. */
function mayReadHost(file: string): boolean {
	return HOST_RESOURCE_READERS.some((folder) => file.startsWith(folder));
}

function readFileSyncText(path: string): string {
	return readFileSync(path, "utf8");
}

/** Reads a JSON file as a record; a malformed file reads as an empty record. */
function readJsonRecord(path: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(readFileSyncText(path));
	return isRecord(parsed) ? parsed : {};
}

/**
 * The entries of one TOML section as written, keyed by name. Only the flat
 * `key = value` shape the project's `bunfig.toml` uses is understood; a line it
 * cannot read is left out, so a check on that key fails loudly instead of
 * passing on a value it guessed.
 */
function readTomlSection(path: string, section: string): Record<string, string> {
	const entries: Record<string, string> = {};
	let current = "";

	for (const line of readFileSyncText(path).split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const header = /^\[([^\]]+)\]$/.exec(trimmed);
		if (header) {
			current = header[1] ?? "";
			continue;
		}
		if (current !== section) continue;
		const pair = /^("?)([^"=]+?)\1\s*=\s*(.+)$/.exec(trimmed);
		if (!pair) continue;
		entries[pair[2] ?? ""] = (pair[3] ?? "").replace(/\s+#.*$/, "").trim();
	}

	return entries;
}

/** The severity of a TOML rule entry: a quoted string or the first element of an array. */
function readTomlSeverity(value: string | undefined): Severity | undefined {
	if (value === undefined) return undefined;
	const quoted = value.startsWith("[") ? /^\[\s*"([^"]*)"/.exec(value)?.[1] : /^"([^"]*)"$/.exec(value)?.[1];
	return quoted === undefined ? undefined : toSeverity(quoted);
}

/** The string entries of an array field, or an empty list when it is not one. */
function readStringArray(record: Record<string, unknown>, key: string): string[] {
	const value = record[key];
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is string => typeof entry === "string");
}

/** Compares an ignore list with the one the project is allowed to have. */
function checkIgnoreList(file: string, actual: Set<string>, allowed: Set<string>, label: string): Finding[] {
	const findings: Finding[] = [];

	for (const entry of actual) {
		if (!allowed.has(entry)) findings.push({ file, problem: `new ${label} entry (${entry})` });
	}
	for (const entry of allowed) {
		if (!actual.has(entry)) findings.push({ file, problem: `removed ${label} entry (${entry})` });
	}

	return findings;
}

function checkIgnoreLists(): Finding[] {
	const oxlint = readJsonRecord(".oxlintrc.json");
	const knip = readJsonRecord("knip.json");
	const knipIgnores = readStringArray(knip, "ignore");

	return [
		...checkIgnoreList(".oxlintrc.json", new Set(readStringArray(oxlint, "ignorePatterns")), ALLOWED_OXLINT_IGNORES, "ignorePatterns"),
		...(knipIgnores.length > 0 ? [{ file: "knip.json", problem: `new knip ignore entry (${knipIgnores.join(", ")})` }] : []),
	];
}

/**
 * `src/repositories` is organized by domain: no loose files in its root, one
 * folder per documented domain, nothing nested deeper than the allowed shape.
 * The folder is the unit a reader navigates by, so it is part of the contract.
 */
function checkRepositoryLayout(): Finding[] {
	const findings: Finding[] = [];
	const entries = readdirSync(REPOSITORIES_ROOT, { withFileTypes: true });
	const actualDomains = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));

	for (const entry of entries) {
		if (entry.isDirectory()) continue;
		findings.push({
			file: `${REPOSITORIES_ROOT}/${entry.name}`,
			problem: "loose file in the repositories root; every repository belongs to a domain folder",
		});
	}

	for (const domain of REPOSITORY_DOMAINS) {
		if (!actualDomains.has(domain)) findings.push({ file: REPOSITORIES_ROOT, problem: `missing repository domain (${domain})` });
	}
	for (const domain of actualDomains) {
		if (!(REPOSITORY_DOMAINS as readonly string[]).includes(domain)) {
			findings.push({ file: `${REPOSITORIES_ROOT}/${domain}`, problem: `undocumented repository domain (${domain})` });
		}
	}

	const files = collectTypeScriptFilesSync(REPOSITORIES_ROOT);
	for (const file of files) {
		if (file.split("/").length > MAX_REPOSITORY_DEPTH) {
			findings.push({ file, problem: `nested deeper than ${MAX_REPOSITORY_DEPTH} path segments` });
		}
	}
	for (const domain of actualDomains) {
		if (!files.some((file) => file.startsWith(`${REPOSITORIES_ROOT}/${domain}/`))) {
			findings.push({ file: `${REPOSITORIES_ROOT}/${domain}`, problem: "empty repository domain" });
		}
	}

	return findings;
}

/**
 * File roles that are private to their repository domain. A repository, reader
 * or writer is a cross-domain API; a pure helper (utils, types, mapper, SQL,
 * schema, constants) is not. Two domains needing the same helper move it to
 * `repositories/shared/` or lift it to the owning domain's root.
 */
const PRIVATE_REPOSITORY_ROLE = /\.(?:utils|types|mapper|sql|schema|constants)$/;

/** The domain a source file belongs to: its service or repository domain, else its top-level folder. */
function repositoryOwner(file: string): string {
	const parts = file.split("/");
	if (parts[1] === "repositories" || parts[1] === "services") return parts[2] ?? "";
	return parts[1] ?? "";
}

/** Cross-domain imports of private repository helpers. */
function checkRepositoryBoundaries(file: string, content: string): Finding[] {
	if (!file.startsWith("src/")) return [];

	const findings: Finding[] = [];
	const pattern = /from "@\/repositories\/([^"]+)"/g;
	let match: RegExpExecArray | null = pattern.exec(content);
	while (match !== null) {
		const spec = match[1] ?? "";
		const [domain = "", ...rest] = spec.split("/");
		const target = rest.at(-1) ?? "";
		const crossesDomain = domain !== "shared" && repositoryOwner(file) !== domain;
		if (crossesDomain && rest.length > 1 && PRIVATE_REPOSITORY_ROLE.test(target)) {
			findings.push({
				file: `${file} -> @/repositories/${spec}`,
				problem: "cross-domain import of a private repository helper; move it to the domain root or repositories/shared",
			});
		}
		match = pattern.exec(content);
	}

	return findings;
}

/** The explicit shutdown list in the composition root. */
const SHUTDOWN_STEPS_BLOCK = /const shutdownSteps: ShutdownStep\[\] = \[([\s\S]*?)\n\];/;

/** One step's name. */
const SHUTDOWN_STEP_NAME = /name: "([a-z-]+)"/g;

/**
 * `docs/lifecycle.md` explains every shutdown step. A step renamed or added in
 * `src/index.ts` without its row leaves the document describing a server that
 * no longer exists, so the two are checked together.
 */
function checkLifecycleDocument(): Finding[] {
	const source = readFileSyncText("src/index.ts");
	const block = SHUTDOWN_STEPS_BLOCK.exec(source)?.[1];
	if (block === undefined) return [{ file: "src/index.ts", problem: "the shutdownSteps block was not found" }];

	const document = readFileSyncText("docs/lifecycle.md");
	const tableRows = document.split("\n").filter((line) => line.startsWith("|"));
	const findings: Finding[] = [];
	for (const match of block.matchAll(SHUTDOWN_STEP_NAME)) {
		const name = match[1] ?? "";
		// A prose mention is not a row: the step cell must carry the name.
		const inTable = tableRows.some((line) => new RegExp(`\`${name}\`\\s*\\|`).test(line));
		if (!inTable) {
			findings.push({ file: "docs/lifecycle.md", problem: `missing row for shutdown step (${name})` });
		}
	}

	return findings;
}

/** Removes the comments from a JSONC document so a commented-out flag cannot satisfy a check. */
function stripJsonComments(text: string): string {
	return text.replaceAll(/^[ \t]*\/\*[\s\S]*?\*\//gm, "").replaceAll(/^[ \t]*\/\/.*$/gm, "");
}

function checkTsconfig(): Finding[] {
	const findings: Finding[] = [];
	// The tsconfig is JSONC, so the flags are read by pattern instead of by parsing.
	const tsconfig = stripJsonComments(readFileSyncText("tsconfig.json"));

	for (const flag of REQUIRED_TSCONFIG_FLAGS) {
		if (!new RegExp(`"${flag}"\\s*:\\s*true`).test(tsconfig)) {
			findings.push({ file: "tsconfig.json", problem: `compilerOptions.${flag} is not true` });
		}
	}
	for (const flag of FORBIDDEN_TSCONFIG_FLAGS) {
		if (!new RegExp(`"${flag}"\\s*:\\s*false`).test(tsconfig)) {
			findings.push({ file: "tsconfig.json", problem: `compilerOptions.${flag} is not false` });
		}
	}

	return findings;
}

/** The local rule plugin must stay registered in `[lint] plugins`, or its rules silently stop running. */
function checkLocalRulePlugin(): Finding[] {
	const plugins = readTomlSection("bunfig.toml", "lint").plugins ?? "";
	const registered = [...plugins.matchAll(/"([^"]+)"/g)].map((match) => match[1]);

	return registered.includes(LOCAL_RULE_PLUGIN)
		? []
		: [{ file: "bunfig.toml", problem: `the local rule plugin ${LOCAL_RULE_PLUGIN} is not registered in [lint] plugins` }];
}

/** The severity of a rule entry that is a plain string or a `[severity, options]` tuple. */
function readPlainSeverity(value: unknown): Severity | undefined {
	if (typeof value === "string") return toSeverity(value);
	if (Array.isArray(value)) return toSeverity(value[0]);
	return undefined;
}

/** Every rule an oxlint override mentions, with the severity it sets. */
function oxlintOverrideRules(override: unknown): Array<{ id: string; severity: Severity | undefined }> {
	if (!isRecord(override)) return [];
	const rules = override.rules;
	if (!isRecord(rules)) return [];
	return Object.entries(rules).map(([id, value]) => ({ id, severity: readPlainSeverity(value) }));
}

/**
 * Reports a rule whose severity is weaker than the contract allows.
 *
 * The root rule map applies everywhere, so a rule there may never be
 * switched off. A scoped override may switch it off, but only when the
 * contract names the reason.
 */
function checkRuleSeverity(
	file: string,
	contract: RuleContract,
	rootSeverity: Severity | undefined,
	overrideSeverities: Array<Severity | undefined>,
): Finding[] {
	return [
		...checkRootSeverity(file, contract, rootSeverity, overrideSeverities.length),
		...checkOverrideSeverities(file, contract, overrideSeverities),
	];
}

/**
 * The root rule map applies everywhere, so a rule there may never be
 * switched off, and it may never be weaker than the contract asks for.
 */
function checkRootSeverity(file: string, contract: RuleContract, rootSeverity: Severity | undefined, overrideCount: number): Finding[] {
	const findings: Finding[] = [];

	if (rootSeverity === undefined) {
		if (overrideCount === 0) findings.push({ file, problem: `rule ${contract.id} is not configured at all` });
		return findings;
	}

	if (rootSeverity === "off") {
		findings.push({ file, problem: `rule ${contract.id} is switched off in the root rule map` });
		return findings;
	}

	const required = SEVERITY_RANK[contract.severity];
	if (SEVERITY_RANK[rootSeverity] < required) {
		findings.push({ file, problem: `rule ${contract.id} is "${rootSeverity}" but the contract requires "${contract.severity}"` });
	}

	return findings;
}

/** A scoped override may switch a rule off, but only when the contract names the reason. */
function checkOverrideSeverities(file: string, contract: RuleContract, overrideSeverities: Array<Severity | undefined>): Finding[] {
	const findings: Finding[] = [];
	const required = SEVERITY_RANK[contract.severity];

	for (const severity of overrideSeverities) {
		if (severity === undefined) continue;
		if (severity === "off") {
			if (contract.relaxation !== undefined) continue;
			findings.push({ file, problem: `rule ${contract.id} is switched off in an override` });
			continue;
		}
		if (SEVERITY_RANK[severity] >= required) continue;
		findings.push({
			file,
			problem: `rule ${contract.id} is "${severity}" in an override but the contract requires "${contract.severity}"`,
		});
	}

	return findings;
}

/** The severities every override sets, keyed by rule id. */
function collectOverrideSeverities(
	overrides: unknown[],
	readRules: (override: unknown) => Array<{ id: string; severity: Severity | undefined }>,
) {
	const severities = new Map<string, Array<Severity | undefined>>();

	for (const override of overrides) {
		for (const entry of readRules(override)) {
			const list = severities.get(entry.id) ?? [];
			list.push(entry.severity);
			severities.set(entry.id, list);
		}
	}

	return severities;
}

function checkBunfigRuleSeverities(): Finding[] {
	const rules = readTomlSection("bunfig.toml", "lint.rules");

	const findings: Finding[] = [];
	for (const contract of BUNFIG_RULE_CONTRACTS) {
		findings.push(...checkRuleSeverity("bunfig.toml", contract, readTomlSeverity(rules[contract.id]), []));
	}
	return findings;
}

/**
 * A global `[lint.rules]` entry wins over a per-path `.oxlintrc.json` override
 * (measured in Bun 1.5.0), so the override silently stops applying. A rule that
 * an override reconfigures must not also be set globally in bunfig.
 */
function checkBunfigDoesNotShadowOxlint(): Finding[] {
	const bunfigRules = readTomlSection("bunfig.toml", "lint.rules");
	const oxlint = readJsonRecord(".oxlintrc.json");
	const overrides = Array.isArray(oxlint.overrides) ? oxlint.overrides : [];

	const findings: Finding[] = [];
	for (const override of overrides) {
		for (const { id } of oxlintOverrideRules(override)) {
			if (bunfigRules[id] === undefined) continue;
			findings.push({ file: "bunfig.toml", problem: `[lint.rules] sets ${id} globally, which shadows its .oxlintrc.json override` });
		}
	}
	return findings;
}

function checkOxlintRuleSeverities(): Finding[] {
	const oxlint = readJsonRecord(".oxlintrc.json");
	const rules = isRecord(oxlint.rules) ? oxlint.rules : {};
	const overrides = Array.isArray(oxlint.overrides) ? oxlint.overrides : [];
	const severities = collectOverrideSeverities(overrides, oxlintOverrideRules);

	const findings: Finding[] = [];
	for (const contract of OXLINT_RULE_CONTRACTS) {
		findings.push(
			...checkRuleSeverity(".oxlintrc.json", contract, readPlainSeverity(rules[contract.id]), severities.get(contract.id) ?? []),
		);
	}
	return findings;
}

/** The rules the quality contract depends on keep their severity. */
function checkRuleSeverities(): Finding[] {
	return [checkBunfigRuleSeverities(), checkOxlintRuleSeverities(), checkBunfigDoesNotShadowOxlint()].flat();
}

async function main(): Promise<void> {
	const files: string[] = [];
	for (const root of GUARDED_ROOTS) {
		files.push(...(await collectTypeScriptFiles(root, { skipFiles: SKIPPED_FILES, skipDirectories: SKIPPED_DIRECTORIES })));
	}

	const findings: Finding[] = [];
	for (const file of files) {
		if (file === GUARD_SCRIPT_PATH) continue;
		const content = await readFile(file, "utf8");
		findings.push(...scanFileForSuppressions(file, content));
		findings.push(...scanFileForExcludedLiterals(file, content));
		findings.push(...scanFileForRawSqlInterpolation(file, content));
		findings.push(...checkRepositoryBoundaries(file, content));
		if (!mayReadHost(file)) findings.push(...scanFileForHostResources(file, content));
	}
	findings.push(
		...checkIgnoreLists(),
		...checkTsconfig(),
		...checkLocalRulePlugin(),
		...checkRuleSeverities(),
		...checkRepositoryLayout(),
		...checkLifecycleDocument(),
	);

	if (findings.length === 0) {
		console.log(
			"Config guard: no suppression comments, no environment-gated test skips, no host resource reads, no literal excluded column references, no raw SQL template interpolation, no new ignore entries, strict TypeScript flags intact, local rule plugin registered, contract rules enabled, no global rule shadowing a scoped override.",
		);
		return;
	}

	for (const finding of findings) {
		console.error(`${finding.file}: ${finding.problem}`);
	}
	console.error(`\n${findings.length} guard violation(s). Fix the cause instead of silencing the linter.`);
	process.exit(1);
}

if (import.meta.main) await main();
