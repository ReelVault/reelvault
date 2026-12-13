/**
 * Fails when the Drizzle schema has changes that no migration captures. drizzle-kit generates into a
 * copy of the migrations folder, so the check never writes a migration into the repository.
 *
 * Before that expensive comparison it also verifies the released-migration registry
 * (`migration-hashes.json`, next to this script): the content hash of every released
 * folder is frozen there, so editing a shipped `migration.sql` fails even though the
 * edit never changes a folder name or the schema↔snapshot agreement. The same pass
 * enforces the one-unreleased-folder rule: at most one folder may sit outside the
 * registry as unreleased (versioned newer than `package.json`, or unversioned).
 */
import { createHash } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const MIGRATIONS = join(ROOT, "src/integrations/drizzle-orm/migrations");
const REGISTRY = join(import.meta.dir, "migration-hashes.json");
const SCHEMAS = "./src/integrations/drizzle-orm/schemas/**/*.schema.ts";
const VERSION_IN_FOLDER = /_(\d+)\.(\d+)\.(\d+)_release$/;
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

interface RegistryPlanInput {
	folders: readonly string[];
	packageVersion: string;
	registry: Readonly<Record<string, string>>;
	/** Current content hash per folder that still has both migration files. */
	hashes: Readonly<Record<string, string>>;
}

type VersionTuple = [number, number, number];

/** The `X.Y.Z` a folder name carries (`<timestamp>_<version>_release`), when it carries one. */
function folderVersion(folder: string): VersionTuple | undefined {
	const match = VERSION_IN_FOLDER.exec(folder);
	if (match === null) return undefined;

	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function parseVersion(version: string): VersionTuple | undefined {
	const match = VERSION_PATTERN.exec(version);
	if (match === null) return undefined;

	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether `version` is at or below `ceiling`, component by component. */
function isAtOrBelowVersion(version: VersionTuple, ceiling: VersionTuple | undefined): boolean {
	if (ceiling === undefined) return false;

	for (const index of [0, 1, 2] as const) {
		const component = version[index];
		const ceilingComponent = ceiling[index];
		if (component !== ceilingComponent) return component < ceilingComponent;
	}

	return true;
}

/**
 * The registry violations among the migration folders on disk: a released folder whose
 * content drifted from its frozen hash, a registry entry without a folder (or a released
 * folder without an entry), and more than one unreleased folder.
 */
export function registryFindings(input: RegistryPlanInput): string[] {
	const findings: string[] = [];
	const folders = new Set(input.folders);
	for (const folder of Object.keys(input.registry)) {
		if (!folders.has(folder)) findings.push(`migration-hashes.json lists ${folder}, but its folder is missing`);
	}

	const packageVersion = parseVersion(input.packageVersion);
	const unreleased: string[] = [];
	for (const folder of input.folders) {
		const registeredHash = input.registry[folder];
		if (registeredHash !== undefined) {
			const currentHash = input.hashes[folder];
			if (currentHash === undefined) findings.push(`migration ${folder} is missing migration.sql or snapshot.json`);
			else if (currentHash !== registeredHash) {
				findings.push(`migration ${folder} changed after release: its content no longer matches migration-hashes.json`);
			}
			continue;
		}

		const version = folderVersion(folder);
		if (version !== undefined && isAtOrBelowVersion(version, packageVersion)) {
			findings.push(`released migration ${folder} has no entry in migration-hashes.json`);
		} else {
			unreleased.push(folder);
		}
	}
	if (unreleased.length > 1) {
		findings.push(
			`more than one unreleased migration folder (${unreleased.join(", ")}): keep exactly one unreleased folder until the release is tagged`,
		);
	}

	return findings;
}

/** The registry file as a folder→hash map; a malformed registry fails the check loudly. */
function parseRegistry(source: string): Record<string, string> {
	const parsed: unknown = JSON.parse(source);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("migration-hashes.json must hold an object mapping migration folders to hashes");
	}

	const registry: Record<string, string> = {};
	for (const [folder, hash] of Object.entries(parsed)) {
		if (typeof hash !== "string") throw new Error(`migration-hashes.json entry ${folder} is not a hash string`);

		registry[folder] = hash;
	}

	return registry;
}

/** The version whose release freezes the folders at or below it. */
function readPackageVersion(source: string): string {
	const parsed: unknown = JSON.parse(source);
	if (typeof parsed !== "object" || parsed === null || !("version" in parsed) || typeof parsed.version !== "string") {
		throw new Error("package.json carries no version string");
	}

	return parsed.version;
}

/** The frozen identity of one folder: SHA-256 over `migration.sql` followed by `snapshot.json`. */
async function migrationHash(folderDirectory: string): Promise<string | undefined> {
	try {
		const [sql, snapshot] = await Promise.all([
			readFile(join(folderDirectory, "migration.sql")),
			readFile(join(folderDirectory, "snapshot.json")),
		]);

		return createHash("sha256").update(sql).update(snapshot).digest("hex");
	} catch {
		return undefined;
	}
}

/** The migration folders drizzle-kit adds to a copy of the migrations; empty when the schema has no drift. */
async function generatedMigrations(copy: string): Promise<string[]> {
	await cp(MIGRATIONS, copy, { recursive: true });
	const before = new Set(await readdir(copy));
	const generate = Bun.spawn({
		cmd: [
			process.execPath,
			"x",
			"--bun",
			"drizzle-kit",
			"generate",
			"--dialect",
			"sqlite",
			"--schema",
			SCHEMAS,
			"--out",
			copy,
			"--name",
			"drift",
		],
		cwd: ROOT,
		stdout: "ignore",
		stderr: "inherit",
	});
	if ((await generate.exited) !== 0) throw new Error("drizzle-kit generate failed");

	return (await readdir(copy)).filter((entry) => !before.has(entry));
}

async function main(): Promise<void> {
	const [packageJsonSource, registrySource, entries] = await Promise.all([
		readFile(join(ROOT, "package.json"), "utf8"),
		readFile(REGISTRY, "utf8"),
		readdir(MIGRATIONS, { withFileTypes: true }),
	]);
	const folders = entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.toSorted();
	const registry = parseRegistry(registrySource);
	const packageVersion = readPackageVersion(packageJsonSource);
	const hashes: Record<string, string> = {};
	for (const folder of folders) {
		if (registry[folder] === undefined) continue;

		const hash = await migrationHash(join(MIGRATIONS, folder));
		if (hash !== undefined) hashes[folder] = hash;
	}

	const findings = registryFindings({ folders, packageVersion, registry, hashes });
	if (findings.length > 0) {
		for (const finding of findings) console.error(finding);
		console.error(`\n${findings.length} migration registry violation(s). Fix the registry, not the released migrations.`);
		process.exitCode = 1;

		return;
	}

	const copy = await mkdtemp(join(tmpdir(), "reelvault-drift-"));
	try {
		const drift = await generatedMigrations(copy);
		if (drift.length > 0) {
			console.error('Schema drift: the schema has changes no migration captures. Run `bun run db:generate --name "..."` and commit it.');
			process.exitCode = 1;
		} else {
			console.log("No schema drift.");
		}
	} finally {
		await rm(copy, { recursive: true, force: true });
	}
}

if (import.meta.main) await main();
