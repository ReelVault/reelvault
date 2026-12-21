// blocks: ok-file — reads and writes the small env file once, while the config loads
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	fchmodSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { type SchemaOptions, type TSchema, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import { constantTimeEquals } from "@/utils/crypto/crypto.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { cookieDomainIssue } from "@/utils/http/cookie-domain.validator";
import { isRecord } from "@/utils/types/type.utils";

const DEFAULT_ROOT_DIR = "./data";
const DEFAULT_APP_PORT = 3030;
const SECRETS_FILE_NAME = "secrets.env";
const PERSISTED_SECRET_KEYS = ["SETUP_TOKEN", "BETTER_AUTH_SECRET"] as const;
const PERSISTED_SECRET_KEY_SET: ReadonlySet<string> = new Set(PERSISTED_SECRET_KEYS);
/** BETTER_AUTH_SECRET derives the DB encryption key and Better Auth state, so new values must be long. */
const MIN_BETTER_AUTH_SECRET_LENGTH = 32;

type PersistedSecretKey = (typeof PERSISTED_SECRET_KEYS)[number];
type SecretValues = Partial<Record<PersistedSecretKey, string>>;
/** Where this boot's value of a persisted secret came from. */
type SecretSource = "environment" | "secrets-file" | "generated";
const secretSources: Partial<Record<PersistedSecretKey, SecretSource>> = {};

/** Keys this boot generated itself — surfaced in targeted first-run log messages. */
export const generatedSecrets: Partial<Record<PersistedSecretKey, boolean>> = {};

/**
 * systemd's notify/watchdog handshake and process identity. `NOTIFY_SOCKET` is
 * set for `Type=notify` units, `INVOCATION_ID` for every unit-started process;
 * they are read once here because `process.env` access belongs to the config layer.
 */
export const systemdNotify: { socketPath: string | undefined; watchdogUsec: string | undefined; invocationId: string | undefined } = {
	socketPath: process.env.NOTIFY_SOCKET,
	watchdogUsec: process.env.WATCHDOG_USEC,
	invocationId: process.env.INVOCATION_ID,
};

function resolveRootDir(): string {
	const configured = process.env.ROOT_DIR?.trim();

	return configured && configured.length > 0 ? configured : DEFAULT_ROOT_DIR;
}

function generateSecret(): string {
	return randomBytes(32).toString("hex");
}

function readSecretsFile(path: string): SecretValues {
	if (!existsSync(path)) return {};

	const parsed: Record<string, string> = {};
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

		const separator = trimmed.indexOf("=");
		if (separator <= 0) continue;

		const key = trimmed.slice(0, separator).trim();
		if (!PERSISTED_SECRET_KEY_SET.has(key)) continue;

		const value = trimmed.slice(separator + 1).trim();
		if (value.length > 0) parsed[key] = value;
	}

	return parsed;
}

/**
 * Atomically replaces the secrets file: the new body goes to a temporary file
 * in the same directory (created `0600` — it holds authentication secrets),
 * is fsynced, then renamed over the target. A crash or failure mid-write can
 * never truncate the live file, which would make the next boot generate fresh
 * secrets and invalidate every session. Exported for `env.test.ts`.
 */
export function writeSecretsFile(path: string, values: SecretValues): void {
	const body = PERSISTED_SECRET_KEYS.map((key) => {
		const value = values[key];

		return typeof value === "string" && value.length > 0 ? `${key}=${value}` : `#${key}=`;
	});
	const tmpPath = `${path}.tmp`;

	try {
		// `fchmodSync` also covers a stale temp file left by a crashed boot: it
		// may carry looser permissions than the create mode applies.
		const fd = openSync(tmpPath, "w", 0o600);
		try {
			fchmodSync(fd, 0o600);
			writeSync(fd, `${body.join("\n")}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmpPath, path);
	} catch (error) {
		rmSync(tmpPath, { force: true, recursive: true });
		throw error;
	}

	// Best effort: persist the rename itself. Directory fsync is unavailable on Windows.
	if (process.platform !== "win32") {
		let dirFd: number | undefined;
		try {
			dirFd = openSync(dirname(path), "r");
			fsyncSync(dirFd);
		} catch {
			// intentionally empty — the rename already landed; only crash durability is best-effort
		} finally {
			if (dirFd !== undefined) closeSync(dirFd);
		}
	}
}

/**
 * An existing secrets file can arrive with a copied or unzipped mode. It holds the master key
 * for every sealed value, so a too-open mode is tightened on every boot (POSIX only - Windows
 * protects the file through ACLs, which `chmod` cannot express).
 */
function restrictSecretsFile(path: string): void {
	if (process.platform === "win32") return;

	let mode: number;
	try {
		mode = statSync(path).mode & 0o777;
	} catch {
		return; // absent: readSecretsFile handles that
	}
	if (mode === 0o600) return;

	try {
		chmodSync(path, 0o600);
		console.warn(`Restricted ${path} from ${mode.toString(8)} to 600 - it holds the server's master secret`);
	} catch (error) {
		console.warn(`Could not restrict ${path} to owner-only permissions: ${errorMessage(error)}`);
	}
}

/**
 * Fills SETUP_TOKEN / BETTER_AUTH_SECRET from the environment, then from
 * `$ROOT_DIR/secrets.env`, generating and persisting whatever is still
 * missing. Keeps sessions stable across restarts without forcing every
 * deployment to hand-craft a .env first.
 */
function bootstrapPersistedSecrets(): void {
	const rootDir = resolveRootDir();
	const secretsPath = join(rootDir, SECRETS_FILE_NAME);
	restrictSecretsFile(secretsPath);
	const fromFile = readSecretsFile(secretsPath);
	const generated: SecretValues = {};
	const effective: SecretValues = {};

	// SETUP_TOKEN is opt-in (public exposure); disabled = never generated, never persisted.
	const managedKeys =
		process.env.SETUP_TOKEN_ENABLED === "true" ? PERSISTED_SECRET_KEYS : PERSISTED_SECRET_KEYS.filter((key) => key !== "SETUP_TOKEN");

	for (const key of managedKeys) {
		const fromEnv = process.env[key]?.trim();
		if (fromEnv) {
			secretSources[key] = "environment";
			const fromFileValue = fromFile[key];
			// An explicit env value wins silently; when secrets.env holds another value, a later
			// boot without the env entry would switch to it (or generate a fresh one) and
			// invalidate every session and sealed value. Names only - never the values.
			if (fromFileValue && !constantTimeEquals(fromEnv, fromFileValue)) {
				console.warn(
					`${key} is set in the environment and differs from ${secretsPath}: the environment value is used. ` +
						`Remove one of the two - changing ${key} invalidates existing sessions and encrypted data.`,
				);
			}
			continue; // explicit env wins; never copied into the file
		}

		const fromPreviousBoot = fromFile[key];
		if (fromPreviousBoot) {
			process.env[key] = fromPreviousBoot;
			effective[key] = fromPreviousBoot;
			secretSources[key] = "secrets-file";
			continue;
		}

		const fresh = generateSecret();
		process.env[key] = fresh;
		effective[key] = fresh;
		generated[key] = fresh;
		generatedSecrets[key] = true;
		secretSources[key] = "generated";
	}

	if (Object.keys(generated).length > 0) {
		// The data folder holds the database, its backups and secrets.env: owner-only
		// from the first creation. An existing folder keeps the operator's mode.
		mkdirSync(rootDir, { recursive: true, mode: 0o700 });
		// A line the parser could not read (e.g. a colon instead of `=`) is about to be
		// replaced by a generated value; keep the original file beside it for recovery.
		if (existsSync(secretsPath)) {
			const backupPath = `${secretsPath}.bak`;
			copyFileSync(secretsPath, backupPath);
			chmodSync(backupPath, 0o600);
			console.warn(`The existing ${secretsPath} did not provide every secret; kept a copy at ${backupPath}`);
		}
		writeSecretsFile(secretsPath, { ...fromFile, ...effective });
		console.warn(`Generated ${Object.keys(generated).join(", ")} and persisted to ${secretsPath}`);
	}
}

/** A `.env` value limited to a fixed set of strings. */
function choice<const T extends string>(values: readonly [T, ...T[]], options?: SchemaOptions) {
	return Type.Union(
		values.map((value) => Type.Literal(value)),
		options,
	);
}

/** An unset `.env` value. Typed `T | undefined`, so tests may clear it under exactOptionalPropertyTypes. */
function optional<T extends TSchema>(schema: T) {
	return Type.Optional(Type.Union([schema, Type.Undefined()]));
}

const envSchema = Type.Object({
	// Production by default: a bare launch (no .env) must not silently run with
	// development-only overhead (query-logger statement proxy, pretty-log worker).
	// Development opt-in goes through .env.
	NODE_ENV: choice(["development", "production", "test"], { default: "production" }),
	// Explicit test-harness flag set by tests/test.preload.ts: disables persisted
	// secrets and file logs while keeping the suite isolated. NODE_ENV=test alone
	// is an ordinary server environment.
	REELVAULT_TEST_MODE: choice(["true", "false"], { default: "false" }),

	APP_PORT: Type.Integer({ minimum: 1, maximum: 65535, default: DEFAULT_APP_PORT }),
	APP_HOST: optional(Type.String({ minLength: 1 })),
	APP_PUBLIC_URL: optional(Type.String()),
	APP_ALLOWED_ORIGINS: optional(Type.String()),
	APP_SECURE: optional(choice(["true", "false"])),
	// HSTS lifetime in seconds for HTTPS answers and the web UI. 0 turns the
	// header off (e.g. a self-signed/local CA that rotates); unset keeps one year.
	APP_HSTS_MAX_AGE: optional(Type.Integer({ minimum: 0 })),
	// Advanced override — normally NOT required.
	// Cookies are host-only by default. Sharing a cookie across subdomains is
	// opt-in: set APP_COOKIE_DOMAIN here, or enable the admin setting
	// `network.shareCookiesAcrossSubdomains` to derive the domain from the
	// trusted Origin header (e.g. "https://rv.lan" → Domain=.rv.lan).
	// Only set this if your reverse-proxy strips or rewrites the Origin header.
	APP_COOKIE_DOMAIN: optional(Type.String()),
	// How many reverse proxies in front of the server may append X-Forwarded-For.
	// 0 (default) ignores the header entirely and treats the TCP peer as the client;
	// 1 for a single nginx/Caddy/Traefik, 2 for CDN + local proxy, and so on.
	APP_TRUSTED_PROXY_COUNT: Type.Integer({ minimum: 0, maximum: 16, default: 0 }),
	// Production telemetry: logs every SQLite statement slower than 100 ms (warn).
	// Off by default — enable while diagnosing storage slowness.
	APP_SLOW_QUERY_LOG: choice(["true", "false"], { default: "false" }),
	// Minimum level written to the log files and stdout. "info" keeps request
	// access logs plus warnings/errors; "debug" adds per-service call tracing and
	// watcher events (more CPU and disk I/O, noticeable on SD-card/NAS hosts).
	LOG_LEVEL: choice(["trace", "debug", "info", "warn", "error", "fatal"], { default: "info" }),
	// Serves the interactive API reference (spec + UI) at /openapi.
	OPENAPI_DOCS_ENABLED: choice(["true", "false"], { default: "true" }),
	// Optional GitHub token for release checks. Unauthenticated checks share a
	// 60-request/hour budget per public IP; a token raises it to 5,000. Needed on
	// shared/NAT addresses, where other users can exhaust the anonymous budget.
	GITHUB_TOKEN: optional(Type.String({ minLength: 1 })),

	// ── Load-test / soak escape hatches — leave unset in production. ──
	// Load tests must not measure the rate limiters (see server.constants),
	// so a soak run raises or disables them without touching defaults.
	// Ceiling on the per-IP global request limiter (unset keeps the stored setting).
	REELVAULT_RATE_LIMIT_GLOBAL_MAX: optional(Type.Integer({ exclusiveMinimum: 0 })),
	// Multiplier applied to every per-route rate limit (unset keeps the stored setting).
	REELVAULT_RATE_LIMIT_ROUTE_MULTIPLIER: optional(Type.Integer({ exclusiveMinimum: 0 })),
	// Per-account login throttle (attempts per 5 minutes; unset keeps the stored setting).
	REELVAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS: optional(Type.Integer({ exclusiveMinimum: 0 })),
	// Benchmark honesty: every MemoryCache reports a miss and drops writes, so
	// `bun run benchmark --no-cache` measures uncached work (set by the runner).
	REELVAULT_BENCH_DISABLE_CACHES: choice(["true", "false"], { default: "false" }),
	// Benchmark honesty: in-flight coalescing (request-dedup middleware and
	// MemoryCache pending loads) is skipped, so concurrent identical requests
	// each do their own work (set by `bun run benchmark --no-dedup`).
	REELVAULT_BENCH_DISABLE_DEDUP: choice(["true", "false"], { default: "false" }),
	// Hardware simulation for benchmark runs (`bun run benchmark --hardware low-end`).
	// Unset in production; the real host values are measured and detected.
	REELVAULT_BENCH_CORES: optional(Type.Integer({ minimum: 1, maximum: 256 })),
	REELVAULT_BENCH_SPEED_FACTOR: optional(Type.Number({ minimum: 0.01, maximum: 10 })),
	REELVAULT_BENCH_TOTAL_MEMORY_KIB: optional(Type.Integer({ minimum: 131_072 })),
	// Per-statement SQLite tracing for the benchmark suites; both unset in production.
	REELVAULT_BENCH_QUERY_TRACE_MS: optional(Type.Number({ minimum: 0 })),
	REELVAULT_BENCH_QUERY_TRACE_FILE: optional(Type.String({ minLength: 1 })),

	ROOT_DIR: Type.String({ minLength: 1, default: DEFAULT_ROOT_DIR }),
	// Installation root (server/, web/, bun/) for a compiled executable, whose
	// module directory is Bun's virtual root; the release launcher exports it.
	// Unset keeps the source-mode walk-up (or the working directory in an exe).
	REELVAULT_INSTALL_ROOT: optional(Type.String({ minLength: 1 })),
	// A file name inside ROOT_DIR, never a path: no separator, NUL, or dot-segment may escape it.
	DB_FILE_NAME: Type.String({
		minLength: 1,
		pattern: String.raw`^(?!\.{1,2}$)[^/\\\u0000]+$`,
		default: "reelvault.sqlite",
	}),
	// Directory with the built web UI (SPA). When unset, `./web` next to the
	// working directory is used if present; without either the server stays API-only.
	APP_WEB_DIST: optional(Type.String()),

	// Absolute path to the ffmpeg/ffprobe binary. Only a fallback: a path saved
	// in the admin UI (system setting) always wins, and an unset value keeps the
	// default command resolved through PATH. Release archives with a bundled
	// ffmpeg set these from start.sh/start.bat.
	APP_FFMPEG_PATH: optional(Type.String()),
	APP_FFPROBE_PATH: optional(Type.String()),

	// Opt-in credential for completing first-run setup. Disabled by default so a
	// home install finishes setup straight from the wizard on this machine;
	// enable before exposing a not-yet-set-up server to an untrusted network,
	// or to finish setup from another device.
	SETUP_TOKEN_ENABLED: choice(["true", "false"], { default: "false" }),
	// Only meaningful when SETUP_TOKEN_ENABLED=true (bootstrap generates and
	// persists it when absent). Explicit values must still be long enough.
	SETUP_TOKEN: optional(Type.String({ minLength: 16 })),
	// Hard floor only: 16 is the shortest value an older install may already have
	// persisted. A value supplied or generated now must be 32+ (checked by
	// betterAuthSecretStrengthIssue after the schema, which knows the provenance).
	BETTER_AUTH_SECRET: Type.String({ minLength: 16 }),
	// Optional machine credential for GET /metrics. Unset means only an admin
	// session can scrape; a configured token is accepted as `Bearer <value>`.
	METRICS_TOKEN: optional(Type.String({ minLength: 16 })),
});

const CONFIG_KEY_PREFIX = /^(?:APP_|REELVAULT_|BETTER_AUTH_)/;
const CONFIG_ONE_OFF_KEYS = ["NODE_ENV", "LOG_LEVEL", "DB_FILE_NAME", "GITHUB_TOKEN", "METRICS_TOKEN", "OPENAPI_DOCS_ENABLED"];
const LAUNCHER_ENV_KEYS: ReadonlySet<string> = new Set(["APP_BUN_FLAGS"]);

function editDistance(left: string, right: string): number {
	const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
	for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
		let diagonal = previous[0] ?? 0;
		previous[0] = leftIndex;
		for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
			const saved = previous[rightIndex] ?? 0;
			const substitution = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
			previous[rightIndex] = Math.min((previous[rightIndex] ?? 0) + 1, (previous[rightIndex - 1] ?? 0) + 1, diagonal + substitution);
			diagonal = saved;
		}
	}

	return previous[right.length] ?? 0;
}

/** Environment keys that look like server configuration but are not in the schema (typos and stale names). */
export function unknownEnvKeys(source: Record<string, string | undefined>): string[] {
	const properties: unknown = Reflect.get(envSchema, "properties");
	const knownKeys = new Set(isRecord(properties) ? Object.keys(properties) : []);
	const unknown: string[] = [];
	for (const [key, value] of Object.entries(source)) {
		if (value === undefined || value === "" || knownKeys.has(key) || LAUNCHER_ENV_KEYS.has(key)) continue;
		const looksLikeConfig = CONFIG_KEY_PREFIX.test(key) || CONFIG_ONE_OFF_KEYS.some((known) => editDistance(key, known) <= 2);
		if (looksLikeConfig) unknown.push(key);
	}

	return unknown.toSorted((left, right) => left.localeCompare(right));
}

/** Benchmark escape hatches present in the process environment, for a production-mode warning. */
export function benchmarkEnvKeys(source: Record<string, string | undefined>): string[] {
	return Object.entries(source)
		.filter(([key, value]) => key.startsWith("REELVAULT_BENCH_") && value !== undefined && value !== "")
		.map(([key]) => key)
		.toSorted((left, right) => left.localeCompare(right));
}

/**
 * Validates an environment against the schema, exiting with the readable report
 * when it is invalid. Defaults and coercion run before the check: env values are
 * always strings.
 */
function parseEnvOrExit(source: Record<string, string>): typeof envSchema.static {
	const normalizedSource = trimRootDirSource(source);
	const nonCanonicalIntegers = nonCanonicalIntegerVariables(normalizedSource);
	if (nonCanonicalIntegers.length > 0) {
		console.error(
			describeEnvIssues(
				nonCanonicalIntegers.map((key) => ({
					path: `/${key}`,
					message: "must be a whole number written as plain digits (no decimal point, exponent or hex prefix)",
				})),
			),
		);
		process.exit(1);
	}

	const input = Value.Convert(envSchema, Value.Default(envSchema, normalizedSource));
	if (!Value.Check(envSchema, input)) {
		console.error(describeEnvIssues([...Value.Errors(envSchema, input)]));
		process.exit(1);
	}

	return input;
}

/** One trimmed ROOT_DIR for every config reader; whitespace-only means unset like resolveRootDir. */
function trimRootDirSource(source: Record<string, string>): Record<string, string> {
	const rootDir = source.ROOT_DIR;
	if (rootDir === undefined) return source;
	const trimmed = rootDir.trim();
	const normalized: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (key === "ROOT_DIR") continue;
		normalized[key] = value;
	}
	if (trimmed.length > 0) normalized.ROOT_DIR = trimmed;

	return normalized;
}

/** A canonical integer env value: decimal digits only. */
const CANONICAL_INTEGER_PATTERN = /^\d+$/;

function isSchema(value: unknown): value is TSchema {
	return typeof value === "object" && value !== null;
}

/** Whether the schema accepts an integer, directly or through a union branch (an optional value is a union with undefined). */
function schemaAcceptsInteger(schema: TSchema): boolean {
	if (Reflect.get(schema, "type") === "integer") return true;

	const branches: unknown = Reflect.get(schema, "anyOf");

	return Array.isArray(branches) && branches.some((branch) => isSchema(branch) && schemaAcceptsInteger(branch));
}

/**
 * Integer variables whose raw value is not canonical decimal digits. TypeBox's
 * converter silently reads "3030.9" as 3030, "1e2" as 1 and "0x10" as 16, so a
 * mistyped APP_TRUSTED_PROXY_COUNT would change a trust setting instead of
 * failing the boot. Exported for `env.test.ts`.
 */
export function nonCanonicalIntegerVariables(source: Record<string, string | undefined>): string[] {
	const properties: unknown = Reflect.get(envSchema, "properties");
	if (!isRecord(properties)) return [];

	const invalid: string[] = [];
	for (const [key, value] of Object.entries(source)) {
		if (value === undefined || CANONICAL_INTEGER_PATTERN.test(value.trim())) continue;

		const schema: unknown = properties[key];
		if (isSchema(schema) && schemaAcceptsInteger(schema)) invalid.push(key);
	}

	return invalid;
}

/**
 * Refuses an invalid environment before the secret bootstrap writes anything: a
 * typo in `.env` must not leave a generated `secrets.env` (or a data directory)
 * behind. The persisted secrets cannot supply these values yet, so the check
 * runs on a copy whose secret slots hold a valid placeholder; the full check
 * below runs again once the real values exist.
 */
function assertEnvValidBeforeSecretBootstrap(): void {
	const input = withoutEmptyEnv({ ...process.env });
	for (const key of PERSISTED_SECRET_KEYS) {
		input[key] ??= "x".repeat(MIN_BETTER_AUTH_SECRET_LENGTH);
	}
	parseEnvOrExit(input);
}

assertEnvValidBeforeSecretBootstrap();

if (process.env.REELVAULT_TEST_MODE === "true") {
	// In-memory only — tests must not touch the filesystem for secrets.
	for (const key of PERSISTED_SECRET_KEYS) {
		if (key === "SETUP_TOKEN" && process.env.SETUP_TOKEN_ENABLED !== "true") continue;

		if (process.env[key]?.trim()) {
			secretSources[key] = "environment";
			continue;
		}

		process.env[key] = generateSecret();
		secretSources[key] = "generated";
	}
} else {
	try {
		bootstrapPersistedSecrets();
	} catch (error) {
		console.error(
			`Cannot use the data directory (ROOT_DIR=${resolveRootDir()}): ${errorMessage(error)}\n` +
				"Point ROOT_DIR at a writable directory or fix its permissions, then start the server again.",
		);
		process.exit(1);
	}
}

/** One line per invalid variable — a raw schema error dump is unreadable for someone editing a .env file. */
export function describeEnvIssues(issues: ReadonlyArray<{ path: string; message: string }>): string {
	// TypeBox reports paths as JSON pointers ("/APP_PORT"); the root object is "".
	const lines = issues.map((issue) => `  - ${issue.path.split("/").filter(Boolean).join(".") || "(root)"}: ${issue.message}`);

	return `Invalid server configuration:\n${lines.join("\n")}\nFix the values in your .env file or environment and start the server again.`;
}

export interface SecretStrengthIssue {
	readonly severity: "warning" | "error";
	readonly message: string;
}

/**
 * Environment variables that carry credentials. A spawned child (ffmpeg,
 * sftp, the SQLite helper) never needs them, so it does not inherit them.
 * Every new secret in {@link envSchema} belongs here too.
 */
export const SECRET_ENV_KEYS: ReadonlySet<string> = new Set(["BETTER_AUTH_SECRET", "SETUP_TOKEN", "METRICS_TOKEN", "GITHUB_TOKEN"]);

/** The given environment without {@link SECRET_ENV_KEYS}; the source object is not modified. */
export function withoutSecretEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (value === undefined || SECRET_ENV_KEYS.has(key)) continue;
		result[key] = value;
	}

	return result;
}

/**
 * The given environment without empty values: a `.env` line `VAR=` is Bun's
 * empty string, which means "unset" for an optional variable, not a value that
 * must satisfy the variable's schema (a bare `SETUP_TOKEN=` used to refuse boot
 * with "Expected union value"). The source object is not modified.
 */
export function withoutEmptyEnv(source: Record<string, string | undefined>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (value === undefined || value === "") continue;
		result[key] = value;
	}

	return result;
}

/**
 * BETTER_AUTH_SECRET derives the database encryption key, seals stored credentials
 * and backs Better Auth state, so a value supplied or generated on this boot must be
 * at least 32 characters. A shorter value already persisted in secrets.env keeps
 * working with a warning: refusing to boot would take an existing install down, and
 * replacing the value would silently invalidate every session and encrypted payload.
 * `source` is what `bootstrapPersistedSecrets` recorded for this boot.
 */
export function betterAuthSecretStrengthIssue(secret: string, source: SecretSource): SecretStrengthIssue | undefined {
	if (secret.length >= MIN_BETTER_AUTH_SECRET_LENGTH) return undefined;

	if (source === "secrets-file") {
		return {
			severity: "warning",
			message:
				`BETTER_AUTH_SECRET in ${SECRETS_FILE_NAME} is only ${secret.length} characters long; ` +
				`${MIN_BETTER_AUTH_SECRET_LENGTH}+ is required for new secrets. It keeps working, ` +
				"but do not replace it unless you accept losing existing sessions and encrypted data.",
		};
	}

	return {
		severity: "error",
		message:
			`Expected at least ${MIN_BETTER_AUTH_SECRET_LENGTH} characters, got ${secret.length}. ` +
			"Use a long random value (e.g. `openssl rand -hex 32`) or unset it to let the server generate and persist one.",
	};
}

/**
 * Parses `APP_PUBLIC_URL` with the same HTTP(S) URL rules the origin trust and
 * Better Auth layers use: a missing value means unset, a bare host gets
 * `http://`, and anything else must parse as an HTTP(S) URL. Invalid values
 * fail boot with a clear variable line instead of an import-time stack trace.
 */
export function parseAppPublicUrl(value: string | undefined): URL | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;

	const url = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new DomainError("validation", `URL must use HTTP or HTTPS, got: ${url.protocol}`, { code: "http.invalid_protocol" });
	}

	return url;
}

/** One readable line for an unusable `APP_PUBLIC_URL`, or null when it is valid/unset. */
export function appPublicUrlIssue(value: string | undefined) {
	try {
		parseAppPublicUrl(value);
	} catch {
		return 'Expected an http:// or https:// URL (for example "http://192.168.1.20:3030").';
	}

	return null;
}

// Defaults and coercion run before the check: env values are always strings.
const envInput = parseEnvOrExit(withoutEmptyEnv({ ...process.env }));

const publicUrlIssue = appPublicUrlIssue(envInput.APP_PUBLIC_URL);
if (publicUrlIssue) {
	console.error(describeEnvIssues([{ path: "/APP_PUBLIC_URL", message: publicUrlIssue }]));
	process.exit(1);
}

const cookieDomain = cookieDomainIssue(envInput.APP_COOKIE_DOMAIN);
if (cookieDomain) {
	console.error(describeEnvIssues([{ path: "/APP_COOKIE_DOMAIN", message: cookieDomain }]));
	process.exit(1);
}

// The schema keeps the legacy 16-character floor for a secret an older install
// already persisted; the provenance-aware rule below requires 32 for anything
// supplied or generated now, and only warns for an existing short value.
const betterAuthSecretIssue = betterAuthSecretStrengthIssue(envInput.BETTER_AUTH_SECRET, secretSources.BETTER_AUTH_SECRET ?? "environment");
if (betterAuthSecretIssue) {
	if (betterAuthSecretIssue.severity === "error") {
		console.error(describeEnvIssues([{ path: "/BETTER_AUTH_SECRET", message: betterAuthSecretIssue.message }]));
		process.exit(1);
	}
	console.warn(betterAuthSecretIssue.message);
}

export const env = envInput;

const unknownKeys = unknownEnvKeys(process.env);
if (unknownKeys.length > 0) {
	console.warn(`Ignoring unrecognized environment variables: ${unknownKeys.join(", ")}`);
}
if (envInput.NODE_ENV === "production") {
	const benchKeys = benchmarkEnvKeys(process.env);
	if (benchKeys.length > 0) {
		console.warn(
			`Benchmark-only variables are set in production: ${benchKeys.join(", ")}. Leave REELVAULT_BENCH_* unset in normal operation.`,
		);
	}
}

/**
 * LOG_LEVEL as the operator set it, or undefined when the value is only the
 * schema default: a stored `system.logs.level` overrides it at boot, and the
 * override is worth reporting only when someone actually set the variable.
 */
const rawLogLevel = process.env.LOG_LEVEL;
export const explicitLogLevel: string | undefined = rawLogLevel === "" ? undefined : rawLogLevel;
