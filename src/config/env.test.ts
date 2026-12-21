import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	benchmarkEnvKeys,
	betterAuthSecretStrengthIssue,
	describeEnvIssues,
	nonCanonicalIntegerVariables,
	SECRET_ENV_KEYS,
	unknownEnvKeys,
	withoutSecretEnv,
	writeSecretsFile,
} from "./env.config";

test("describeEnvIssues lists one line per invalid variable with a fix hint", () => {
	const message = describeEnvIssues([
		{ path: "/APP_PORT", message: "Expected integer" },
		{ path: "", message: "Something general" },
	]);

	expect(message).toContain("  - APP_PORT: Expected integer");
	expect(message).toContain("  - (root): Something general");
	expect(message).toContain(".env");
});

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function tempSecretsPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "rv-secrets-"));
	tempDirs.push(dir);

	return join(dir, "secrets.env");
}

test("writeSecretsFile replaces a loosely-permissioned file with owner-only permissions and no temp residue", () => {
	const path = tempSecretsPath();
	writeFileSync(path, "SETUP_TOKEN=old-setup-token\nBETTER_AUTH_SECRET=old-auth-secret\n", { mode: 0o644 });
	chmodSync(path, 0o644);

	writeSecretsFile(path, { SETUP_TOKEN: "setup-token-value", BETTER_AUTH_SECRET: "auth-secret-value" });

	expect(readFileSync(path, "utf8")).toBe("SETUP_TOKEN=setup-token-value\nBETTER_AUTH_SECRET=auth-secret-value\n");
	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(readdirSync(join(path, ".."))).toEqual(["secrets.env"]);
});

test("writeSecretsFile keeps the previous secrets untouched and cleans the temp file when the write fails", () => {
	const path = tempSecretsPath();
	writeFileSync(path, "SETUP_TOKEN=old-setup-token\nBETTER_AUTH_SECRET=old-auth-secret\n", { mode: 0o600 });
	// A directory at the temp path makes the temp write fail before any rename.
	mkdirSync(`${path}.tmp`);

	let caught: unknown;
	try {
		writeSecretsFile(path, { SETUP_TOKEN: "setup-token-value", BETTER_AUTH_SECRET: "auth-secret-value" });
	} catch (error) {
		caught = error;
	}

	expect(caught).toBeInstanceOf(Error);
	expect(readFileSync(path, "utf8")).toBe("SETUP_TOKEN=old-setup-token\nBETTER_AUTH_SECRET=old-auth-secret\n");
	expect(readdirSync(join(path, ".."))).toEqual(["secrets.env"]);
});

test("rejects a newly supplied BETTER_AUTH_SECRET shorter than 32 characters", () => {
	const issue = betterAuthSecretStrengthIssue("x".repeat(31), "environment");

	expect(issue?.severity).toBe("error");
});

test("accepts a 32-character BETTER_AUTH_SECRET from the environment", () => {
	expect(betterAuthSecretStrengthIssue("x".repeat(32), "environment")).toBeUndefined();
});

test("keeps a short BETTER_AUTH_SECRET persisted by an older install working with a warning", () => {
	const issue = betterAuthSecretStrengthIssue("x".repeat(20), "secrets-file");

	expect(issue?.severity).toBe("warning");
	expect(issue?.message).toContain("secrets.env");
});

test("documents every secret environment key in .env.example", () => {
	const example = readFileSync(join(import.meta.dir, "../../.env.example"), "utf8");
	const documented = new Set([...example.matchAll(/^(?:#\s*)?([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]));

	expect([...SECRET_ENV_KEYS].filter((key) => !documented.has(key))).toEqual([]);
});

test("drops credential variables from a child process environment without touching the source", () => {
	const source = {
		PATH: "/usr/bin",
		LANG: "C",
		BETTER_AUTH_SECRET: "auth",
		SETUP_TOKEN: "setup",
		METRICS_TOKEN: "metrics",
		GITHUB_TOKEN: "github",
	};

	expect(withoutSecretEnv(source)).toEqual({ PATH: "/usr/bin", LANG: "C" });
	expect(source.BETTER_AUTH_SECRET).toBe("auth");
});

test("flags integer variables TypeBox would silently reinterpret", () => {
	const source = {
		APP_PORT: "3030.9",
		APP_TRUSTED_PROXY_COUNT: "1e1",
		REELVAULT_RATE_LIMIT_GLOBAL_MAX: "0x10",
		LOG_LEVEL: "1e2",
	};

	expect(nonCanonicalIntegerVariables(source)).toEqual(["APP_PORT", "APP_TRUSTED_PROXY_COUNT", "REELVAULT_RATE_LIMIT_GLOBAL_MAX"]);
});

test("flags configuration-like unknown keys and near-miss names while ignoring unrelated system variables", () => {
	expect(
		unknownEnvKeys({
			APP_PORT: "3030",
			APP_PORRT: "3030",
			REELVAULT_BENCH_CORES: "4",
			REELVAULT_UNKNOWN_FLAG: "1",
			LOG_LEVL: "debug",
			PATH: "/usr/bin",
			GITHUB_ACTIONS: "true",
			APP_BUN_FLAGS: "--smol",
		}),
	).toEqual(["APP_PORRT", "LOG_LEVL", "REELVAULT_UNKNOWN_FLAG"]);
});

test("lists benchmark-only variables present in the environment", () => {
	expect(benchmarkEnvKeys({ REELVAULT_BENCH_CORES: "4", REELVAULT_BENCH_DISABLE_CACHES: "", PATH: "/bin" })).toEqual([
		"REELVAULT_BENCH_CORES",
	]);
});

test("accepts canonical integer values and ignores non-integer variables", () => {
	const source = { APP_PORT: "3030", APP_TRUSTED_PROXY_COUNT: "0", REELVAULT_BENCH_CORES: "8", APP_HOST: "0.0.0.0", SETUP_TOKEN: "" };

	expect(nonCanonicalIntegerVariables(source)).toEqual([]);
});

const BOOT_SCRIPT = 'await import("./src/config/env.config.ts")';
const repoRoot = join(import.meta.dir, "../..");

/** The real boot environment: production mode, no inherited test secret, a throwaway data directory. */
function bootEnv(rootDir: string, overrides: Record<string, string> = {}): Record<string, string> {
	const inherited: Record<string, string> = {};
	for (const [key, value] of Object.entries(Bun.env)) {
		if (value !== undefined && key !== "BETTER_AUTH_SECRET" && key !== "ROOT_DIR" && key !== "REELVAULT_TEST_MODE") inherited[key] = value;
	}

	return { ...inherited, NODE_ENV: "production", SETUP_TOKEN_ENABLED: "false", ROOT_DIR: rootDir, ...overrides };
}

function boot(rootDir: string, overrides: Record<string, string> = {}) {
	// --no-env-file: the checked-out .env must not shadow the environment under test.
	return Bun.spawnSync([process.execPath, "--no-env-file", "-e", BOOT_SCRIPT], { cwd: repoRoot, env: bootEnv(rootDir, overrides) });
}

test("boots with a warning when secrets.env holds a short BETTER_AUTH_SECRET", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);
	writeFileSync(join(root, "secrets.env"), `BETTER_AUTH_SECRET=${"x".repeat(20)}\n`, { mode: 0o600 });

	const result = boot(root);

	expect(result.exitCode).toBe(0);
	expect(result.stderr.toString()).toContain("secrets.env");
});

test("warns, naming no values, when the environment and secrets.env carry different BETTER_AUTH_SECRETs", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);
	const persisted = "p".repeat(40);
	const fromEnvironment = "e".repeat(40);
	writeFileSync(join(root, "secrets.env"), `BETTER_AUTH_SECRET=${persisted}\n`, { mode: 0o600 });

	const result = boot(root, { BETTER_AUTH_SECRET: fromEnvironment });

	expect(result.exitCode).toBe(0);
	const stderr = result.stderr.toString();
	expect(stderr).toContain("BETTER_AUTH_SECRET is set in the environment and differs from");
	expect(stderr).not.toContain(persisted);
	expect(stderr).not.toContain(fromEnvironment);
	// The environment value wins for this boot but is never copied over the persisted one.
	expect(readFileSync(join(root, "secrets.env"), "utf8")).toBe(`BETTER_AUTH_SECRET=${persisted}\n`);
});

test("stays quiet when the environment and secrets.env carry the same BETTER_AUTH_SECRET", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);
	const shared = "s".repeat(40);
	writeFileSync(join(root, "secrets.env"), `BETTER_AUTH_SECRET=${shared}\n`, { mode: 0o600 });

	const result = boot(root, { BETTER_AUTH_SECRET: shared });

	expect(result.exitCode).toBe(0);
	expect(result.stderr.toString()).not.toContain("differs from");
});

test("NODE_ENV=test alone still persists generated secrets", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);

	const result = boot(root, { NODE_ENV: "test" });

	expect(result.exitCode).toBe(0);
	expect(existsSync(join(root, "secrets.env"))).toBe(true);
});

test("the explicit test preload flag keeps generated secrets in memory", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);

	const result = boot(root, { NODE_ENV: "test", REELVAULT_TEST_MODE: "true" });

	expect(result.exitCode).toBe(0);
	expect(existsSync(join(root, "secrets.env"))).toBe(false);
});

test("creates a missing data directory owner-only", () => {
	const parent = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(parent);
	const root = join(parent, "data");

	const result = boot(root);

	expect(result.exitCode).toBe(0);
	expect(statSync(root).mode & 0o777).toBe(0o700);
});

test("warns about an unknown configuration key without refusing to boot", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-unknown-env-"));
	tempDirs.push(root);

	const result = boot(root, { APP_PORTT: "3030" });

	expect(result.exitCode).toBe(0);
	expect(result.stderr.toString()).toContain("APP_PORTT");
});

test("warns when benchmark-only variables are set in production", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-bench-env-"));
	tempDirs.push(root);

	const result = boot(root, { REELVAULT_BENCH_CORES: "4" });

	expect(result.exitCode).toBe(0);
	expect(result.stderr.toString()).toContain("REELVAULT_BENCH_CORES");
});

test("trims ROOT_DIR once for paths and persisted secrets", () => {
	const parent = mkdtempSync(join(tmpdir(), "rv-root-trim-"));
	tempDirs.push(parent);
	const root = join(parent, "data");

	const result = boot(root, { ROOT_DIR: `  ${root}  ` });

	expect(result.exitCode).toBe(0);
	expect(existsSync(join(root, "secrets.env"))).toBe(true);
});

test("refuses to boot when the environment supplies a short BETTER_AUTH_SECRET", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);

	const result = boot(root, { BETTER_AUTH_SECRET: "x".repeat(20) });

	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("BETTER_AUTH_SECRET");
});

test("an invalid environment exits before generating or persisting secrets", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);

	const result = boot(root, { APP_PORT: "not-a-port" });

	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("APP_PORT");
	expect(existsSync(join(root, "secrets.env"))).toBe(false);
	expect(readdirSync(root)).toEqual([]);
});

test("refuses a DB_FILE_NAME that escapes ROOT_DIR", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);

	const result = boot(root, { DB_FILE_NAME: "../escape.sqlite" });

	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("DB_FILE_NAME");
});

test("refuses to boot when an integer variable is written as an exponent", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);

	const result = boot(root, { APP_TRUSTED_PROXY_COUNT: "1e1" });

	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("APP_TRUSTED_PROXY_COUNT");
	expect(result.stderr.toString()).toContain("plain digits");
});

test("refuses to boot with a clear variable line when APP_PUBLIC_URL is not an HTTP(S) URL", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);

	const result = boot(root, { APP_PUBLIC_URL: "ftp://example.com" });

	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("APP_PUBLIC_URL");
	expect(result.stderr.toString()).toContain("http:// or https://");
});

test("boots with a valid http(s) APP_PUBLIC_URL", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);

	const result = boot(root, { APP_PUBLIC_URL: "http://192.168.1.20:3030" });

	expect(result.exitCode).toBe(0);
});

test("refuses to boot with a malformed APP_COOKIE_DOMAIN", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);

	const result = boot(root, { APP_COOKIE_DOMAIN: ".rv.lan\r\nX-Injected: 1" });

	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("APP_COOKIE_DOMAIN");
});

test("boots with a valid APP_COOKIE_DOMAIN", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);

	const result = boot(root, { APP_COOKIE_DOMAIN: ".rv.lan" });

	expect(result.exitCode).toBe(0);
});

test("boots when an optional variable is present but empty", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);

	// Copying .env.example leaves `SETUP_TOKEN=` behind, which Bun loads as "".
	const result = boot(root, { SETUP_TOKEN: "", GITHUB_TOKEN: "" });

	expect(result.exitCode).toBe(0);
	expect(result.stderr.toString()).not.toContain("Expected union value");
});

test("tightens an existing secrets.env that was copied with a world-readable mode", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);
	writeFileSync(join(root, "secrets.env"), `BETTER_AUTH_SECRET=${"x".repeat(40)}\n`, { mode: 0o644 });
	chmodSync(join(root, "secrets.env"), 0o644);

	const result = boot(root);

	expect(result.exitCode).toBe(0);
	expect(statSync(join(root, "secrets.env")).mode & 0o777).toBe(0o600);
	expect(result.stderr.toString()).toContain("600");
});

test("keeps a backup of an unparseable secrets.env before generating a new secret", () => {
	const root = mkdtempSync(join(tmpdir(), "rv-secrets-boot-"));
	tempDirs.push(root);
	const original = "BETTER_AUTH_SECRET: colon-instead-of-equals\n";
	writeFileSync(join(root, "secrets.env"), original, { mode: 0o600 });

	const result = boot(root);

	expect(result.exitCode).toBe(0);
	expect(readFileSync(join(root, "secrets.env.bak"), "utf8")).toBe(original);
});
