import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { isSystemSettingKey, SYSTEM_SETTINGS } from "@/config/system-settings.definitions";
import type { SettingDefinition } from "@/config/system-settings.types";
import { decryptSecret, encryptSecret } from "@/utils/crypto/secret-crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isSubpath } from "@/utils/filesystem/path.utils";
import { isLocalNetworkHost } from "@/utils/http/origin-trust.utils";
import { redactUrlSecret } from "@/utils/logging/sanitize.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isFiniteNumber, isNonEmptyString, isRecord } from "@/utils/types/type.utils";
import type { BackupTarget, RedactedBackupTarget } from "./backup-targets.types";

/** The targets live in the settings table as JSON, so adding one needs no migration. */
export const BACKUP_TARGETS_SETTING_KEY = "system.database.backupTargets";
export const BACKUP_TARGETS_DEFAULT_VALUE = "[]";
export const REDACTED_SECRET = "***";

/** A fully secret setting publishes this marker instead of its value. */
export const REDACTED_SETTING_VALUE = "[REDACTED]";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_RETENTION_COUNT = 7;
const MAX_RETENTION_COUNT = 100;

function invalidTargets(): DomainError {
	return new DomainError("validation", "Offsite backup targets must be a JSON array of valid targets", {
		code: "backup.targets_invalid",
	});
}

function invalidTarget(id: string): DomainError {
	return new DomainError("validation", "Invalid offsite backup target", { code: "backup.target_invalid", params: { id } });
}

/** A target that is well-formed but would send the database copy in clear text: name the host and the fix. */
function insecureEndpoint(id: string, endpoint: URL): DomainError {
	return new DomainError(
		"validation",
		`S3 backup endpoint ${endpoint.origin} uses plain HTTP on a public host; switch it to HTTPS or a local-network address`,
		{ code: "backup.target_invalid", params: { id, endpoint: endpoint.origin, reason: "plain_http_endpoint" } },
	);
}

function targetId(value: unknown): string {
	return isNonEmptyString(value) && value.length <= 64 ? value : "unknown";
}

function commonFields(value: Record<string, unknown>, id: string): { id: string; enabled: boolean; retentionCount: number } {
	const enabled = value.enabled === undefined ? true : value.enabled;
	const retentionCount = value.retentionCount === undefined ? DEFAULT_RETENTION_COUNT : value.retentionCount;
	if (typeof enabled !== "boolean" || !isFiniteNumber(retentionCount) || !Number.isInteger(retentionCount)) throw invalidTarget(id);
	if (retentionCount < 1 || retentionCount > MAX_RETENTION_COUNT) throw invalidTarget(id);

	return { id, enabled, retentionCount };
}

function pathsOverlap(left: string, right: string): boolean {
	return left === right || isSubpath(left, right) || isSubpath(right, left);
}

/** Resolves existing symlinks on the path and its nearest existing ancestor, keeping unresolved tail segments. */
function canonicalPath(path: string): string {
	const absolute = resolve(path);
	try {
		return realpathSync(absolute);
	} catch {
		// The target (or part of it) does not exist yet; resolve the existing ancestor below.
	}
	let current = absolute;
	const missingSegments: string[] = [];
	for (;;) {
		const parent = dirname(current);
		if (parent === current) return absolute;
		missingSegments.unshift(basename(current));
		current = parent;
		try {
			return resolve(realpathSync(current), ...missingSegments);
		} catch {
			// Keep walking up until an existing ancestor can be resolved.
		}
	}
}

function isSymlinkTarget(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

/** Whether a local backup target overlaps the server data directory or any library root. Symlinked targets are refused. */
export function localTargetConflictsWithRoots(
	dir: string,
	libraryRoots: readonly string[] = [],
	backupsDir: string = serverConfig.paths.backups,
): boolean {
	const absolute = resolve(dir);
	if (isSymlinkTarget(absolute)) return true;
	const target = canonicalPath(absolute);
	const forbidden = [env.ROOT_DIR, backupsDir, ...libraryRoots].map((root) => canonicalPath(root));

	return forbidden.some((root) => pathsOverlap(target, root));
}

function parseLocal(value: Record<string, unknown>, id: string, backupsDir: string, libraryRoots: readonly string[]): BackupTarget {
	if (!isNonEmptyString(value.dir)) throw invalidTarget(id);
	const dir = resolve(value.dir);
	if (localTargetConflictsWithRoots(dir, libraryRoots, backupsDir)) throw invalidTarget(id);

	return { ...commonFields(value, id), type: "local", dir };
}

const SEALED_SECRET_PREFIXES = ["v1.", "v2."] as const;
/** Segment shapes of a sealed secret: 12-byte IV, body and 16-byte auth tag, base64url. */
const SEALED_IV_PATTERN = /^[A-Za-z0-9_-]{16}$/;
const SEALED_BODY_PATTERN = /^[A-Za-z0-9_-]+$/;
const SEALED_TAG_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** A stored value written by the sealing code, as opposed to a typed-in plaintext. */
function hasSealedSecretPrefix(value: string): boolean {
	return SEALED_SECRET_PREFIXES.some((prefix) => value.startsWith(prefix));
}

/** Associated data that ties a sealed S3 secret to its target row. */
function backupTargetSecretContext(id: string): string {
	return `backup-target:${id}`;
}

/** A stored secret is sealed; a plaintext one from an earlier version, or one just typed in, is used as it is. */
function openSecret(stored: string, id: string): string {
	if (!hasSealedSecretPrefix(stored)) return stored;
	try {
		return decryptSecret(stored, env.BETTER_AUTH_SECRET, { context: backupTargetSecretContext(id) });
	} catch {
		return stored;
	}
}

/**
 * The shape `encryptSecret` produces: a version prefix plus base64url IV (12
 * bytes), body and auth tag (16 bytes) segments. A stored value with this shape
 * that does not decrypt was sealed under another master secret (e.g. after a
 * `BETTER_AUTH_SECRET` rotation) or corrupted — never a typed-in plaintext.
 */
function hasSealedSecretShape(value: string): boolean {
	const parts = value.split(".");
	if (parts.length !== 4) return false;
	const [version, iv, body, authTag] = parts;
	const knownVersion = version === "v1" || version === "v2";

	return knownVersion && SEALED_IV_PATTERN.test(iv ?? "") && SEALED_BODY_PATTERN.test(body ?? "") && SEALED_TAG_PATTERN.test(authTag ?? "");
}

/**
 * The write-side counterpart of {@link openSecret}. Re-sealing a secret whose
 * decryption failed would encrypt the ciphertext itself and permanently
 * destroy the key, so an undecryptable sealed value refuses the save instead.
 * The read path keeps returning the stored value so the settings stay editable
 * and the secret can be replaced; a version-prefixed plaintext that is not
 * ciphertext-shaped is a typed-in secret and still seals as itself.
 */
function openSecretForSeal(stored: string, id: string): string {
	if (!hasSealedSecretPrefix(stored)) return stored;
	try {
		return decryptSecret(stored, env.BETTER_AUTH_SECRET, { context: backupTargetSecretContext(id) });
	} catch (error) {
		if (!hasSealedSecretShape(stored)) return stored;
		throw new DomainError("validation", "Stored backup target secret cannot be decrypted with the current server secret", {
			code: "backup.target_secret_undecryptable",
			cause: error,
			params: { id },
		});
	}
}

function sealTargetSecret(item: unknown): unknown {
	if (!(isRecord(item) && item.type === "s3" && typeof item.secretAccessKey === "string")) return item;
	const id = targetId(item.id);
	if (item.secretAccessKey === REDACTED_SECRET || item.secretAccessKey === REDACTED_SETTING_VALUE) throw invalidTarget(id);

	return {
		...item,
		secretAccessKey: encryptSecret(openSecretForSeal(item.secretAccessKey, id), env.BETTER_AUTH_SECRET, {
			context: backupTargetSecretContext(id),
		}),
	};
}

/**
 * A settings export redacts S3 secrets to `***`. Importing that document back must keep the
 * stored secret instead of sealing the marker literally, so every redacted target copies its
 * secret from the currently stored target with the same id; an unmatched marker is refused
 * by the seal step.
 */
export function restoreRedactedBackupTargetSecrets(incoming: string, current: string): string {
	const incomingParsed = safeParseJson(incoming);
	if (!Array.isArray(incomingParsed)) return incoming;
	const incomingItems: unknown[] = incomingParsed;

	const currentParsed = safeParseJson(current);
	const currentById = new Map<string, Record<string, unknown>>();
	if (Array.isArray(currentParsed)) {
		for (const item of currentParsed) {
			if (isRecord(item) && typeof item.id === "string") currentById.set(item.id, item);
		}
	}

	const merged = incomingItems.map((item) => {
		if (!(isRecord(item) && item.type === "s3" && item.secretAccessKey === REDACTED_SECRET)) return item;
		const existing = currentById.get(String(item.id));
		if (
			existing?.type === "s3" &&
			typeof existing.secretAccessKey === "string" &&
			existing.secretAccessKey !== REDACTED_SECRET &&
			existing.secretAccessKey !== REDACTED_SETTING_VALUE
		) {
			return { ...item, secretAccessKey: existing.secretAccessKey };
		}

		return item;
	});

	return JSON.stringify(merged);
}

/** The document as it is written to the settings table: every S3 secret sealed, so it never lands in a backup in clear. */
export function sealBackupTargetSecrets(serialized: string): string {
	const parsed: unknown = JSON.parse(serialized);
	if (!Array.isArray(parsed)) return serialized;

	return JSON.stringify(parsed.map((item) => sealTargetSecret(item)));
}

function parseS3(value: Record<string, unknown>, id: string): BackupTarget {
	if (
		!(
			isNonEmptyString(value.endpoint) &&
			isNonEmptyString(value.bucket) &&
			isNonEmptyString(value.region) &&
			isNonEmptyString(value.accessKeyId) &&
			isNonEmptyString(value.secretAccessKey)
		)
	) {
		throw invalidTarget(id);
	}

	let endpoint: URL;
	try {
		endpoint = new URL(value.endpoint);
	} catch {
		throw invalidTarget(id);
	}
	if (endpoint.username || endpoint.password) throw invalidTarget(id);
	// A backup is a full copy of the database (and the request carries the S3 secret): plain HTTP is
	// only tolerable to a host that is already on the local network, never to a public endpoint.
	if (endpoint.protocol === "http:" && !isLocalNetworkHost(endpoint.hostname)) throw insecureEndpoint(id, endpoint);
	if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") throw invalidTarget(id);

	const prefix = value.prefix === undefined ? "" : value.prefix;
	const pathStyle = value.pathStyle === undefined ? true : value.pathStyle;
	if (typeof prefix !== "string" || prefix.includes("\\") || typeof pathStyle !== "boolean") throw invalidTarget(id);

	return {
		...commonFields(value, id),
		type: "s3",
		endpoint: endpoint.href,
		bucket: value.bucket,
		region: value.region,
		accessKeyId: value.accessKeyId,
		secretAccessKey: openSecret(value.secretAccessKey, id),
		prefix,
		pathStyle,
	};
}

const CONTROL_CHARACTERS = /\p{Cc}/u;
const WHITESPACE = /\s/u;

/** A value that reaches the `sftp` command line or its batch script: no control characters, so no line can be injected. */
function isSftpText(value: unknown): value is string {
	return isNonEmptyString(value) && !CONTROL_CHARACTERS.test(value);
}

/** The `user@host` destination: a leading dash would be read as an ssh option, so it is refused along with whitespace. */
function isSftpDestinationPart(value: unknown): value is string {
	return isSftpText(value) && !value.startsWith("-") && !WHITESPACE.test(value);
}

function parseSftp(value: Record<string, unknown>, id: string): BackupTarget {
	const port = value.port === undefined ? 22 : value.port;
	const knownHostsPath = value.knownHostsPath === undefined ? join(homedir(), ".ssh", "known_hosts") : value.knownHostsPath;
	if (
		!(isSftpDestinationPart(value.host) && isFiniteNumber(port) && Number.isInteger(port)) ||
		port < 1 ||
		port > 65_535 ||
		!isSftpDestinationPart(value.username) ||
		!isSftpText(value.privateKeyPath) ||
		!isSftpText(value.remoteDir) ||
		!isSftpText(knownHostsPath)
	) {
		throw invalidTarget(id);
	}

	return {
		...commonFields(value, id),
		type: "sftp",
		host: value.host,
		port,
		username: value.username,
		privateKeyPath: value.privateKeyPath,
		remoteDir: value.remoteDir,
		knownHostsPath,
	};
}

function parseTarget(value: unknown, backupsDir: string, libraryRoots: readonly string[]): BackupTarget {
	if (!isRecord(value)) throw invalidTarget("unknown");
	const id = targetId(value.id);
	if (typeof value.id !== "string" || !ID_PATTERN.test(value.id)) throw invalidTarget(id);

	const type = value.type;
	if (type === "local") return parseLocal(value, id, backupsDir, libraryRoots);
	if (type === "s3") return parseS3(value, id);
	if (type === "sftp") return parseSftp(value, id);

	throw invalidTarget(id);
}

/** Validates the stored JSON. A single bad target rejects the whole document so a typo is never applied silently. */
export function parseBackupTargets(
	raw: unknown,
	backupsDir: string = serverConfig.paths.backups,
	libraryRoots: readonly string[] = [],
): BackupTarget[] {
	if (typeof raw !== "string") throw invalidTargets();

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw invalidTargets();
	}
	if (!Array.isArray(parsed)) throw invalidTargets();

	const targets = parsed.map((item) => parseTarget(item, backupsDir, libraryRoots));
	if (new Set(targets.map((target) => target.id)).size !== targets.length) throw invalidTargets();

	return targets;
}

/** Replaces every secret with a fixed marker; the shape and all non-secret fields stay intact. */
export function redactBackupTarget(target: BackupTarget): RedactedBackupTarget {
	if (target.type === "s3") return { ...target, secretAccessKey: REDACTED_SECRET };

	return target;
}

/**
 * Redacts one value according to its definition's `redaction` metadata. An
 * unmarked definition publishes the value unchanged; a `structured` value is
 * the offsite backup-target document, whose validator masks its own secrets.
 * Takes the definition so the decision does not depend on the key registry.
 */
export function redactSettingValueForDefinition(definition: Pick<SettingDefinition, "redaction">, value: unknown): unknown {
	if (definition.redaction === "secret") return typeof value === "string" && value.length > 0 ? REDACTED_SETTING_VALUE : value;
	if (definition.redaction === "url") return typeof value === "string" ? redactUrlSecret(value) : value;
	if (definition.redaction !== "structured" || typeof value !== "string") return value;

	try {
		return JSON.stringify(parseBackupTargets(value).map((target) => redactBackupTarget(target)));
	} catch {
		return BACKUP_TARGETS_DEFAULT_VALUE;
	}
}

/**
 * Redacts one setting for any generic settings view or audit snapshot. An
 * unparsable document is published as the empty default rather than echoed.
 */
export function redactSettingValue(key: string, value: unknown): unknown {
	if (!isSystemSettingKey(key)) return value;

	return redactSettingValueForDefinition(SYSTEM_SETTINGS[key], value);
}
