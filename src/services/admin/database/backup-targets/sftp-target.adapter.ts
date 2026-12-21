import { spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { join } from "node:path";

import { withoutSecretEnv } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { hashBackupFile } from "@/services/admin/database/backup-file-hash.utils";
import {
	backupInstanceId,
	type BackupManifest,
	backupManifestPath,
	isBackupManifest,
} from "@/services/admin/database/backup-manifest.utils";
import { timeoutSignal } from "@/utils/async/cancellation.utils";
import { constantTimeEquals } from "@/utils/crypto/crypto.utils";
import { withTempPath } from "@/utils/filesystem/file.utils";
import { safeParseJson } from "@/utils/text/json.utils";

import type { BackupReplication, SftpBackupTarget } from "./backup-targets.types";
import {
	BACKUP_FILE_PATTERN,
	backupManifestName,
	joinRemoteDir,
	newestVerifiedHint,
	selectBackupsToDelete,
	targetError,
} from "./backup-targets.utils";

const SFTP_CONNECT_TIMEOUT_MS = 30_000;
const SFTP_BATCH_TIMEOUT_MS = 30_000;
const SFTP_DELETE_TIMEOUT_MS = 1_000;
const MIN_TRANSFER_BYTES_PER_SECOND = 128 * 1024;
const SERVER_ALIVE_INTERVAL_SECONDS = 15;
const SERVER_ALIVE_COUNT_MAX = 4;
const LIST_WHITESPACE_REGEX = /\s+/;
/**
 * Bounds accumulated stdout+stderr of one batch (the retention listing is parsed
 * from stdout). Same bound as the S3 adapter's `LIST_PAGE_MAX_BYTES`: a remote
 * directory listing past this is not a plausible backup catalog, and an
 * unbounded buffer would let a hostile or broken server exhaust memory.
 */
const SFTP_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

/** Bounds a transfer batch by payload at a conservative floor rate, instead of the fixed connect-scale timeout. */
function transferTimeoutMs(bytes: number): number {
	return SFTP_BATCH_TIMEOUT_MS + Math.ceil(bytes / MIN_TRANSFER_BYTES_PER_SECOND) * 1000;
}

type Binaries = (name: string) => string | null;

function systemBinaries(name: string): string | null {
	return Bun.which(name) ?? null;
}

/** SFTP is opt-in through the host's OpenSSH `sftp` batch client; no npm dependency is needed. */
export function sftpBinariesAvailable(which: Binaries = systemBinaries): boolean {
	return which("sftp") !== null;
}

export function assertSftpSupported(id: string, which: Binaries = systemBinaries): void {
	if (!sftpBinariesAvailable(which)) {
		throw targetError("backup.target_unsupported", "SFTP needs the sftp binary on the server", id);
	}
}

const DOUBLE_BACKSLASH = String.raw`\\`;
const ESCAPED_QUOTE = String.raw`\"`;

/** Pre-creates the local download target owner-only so sftp never writes secrets with the remote mode. */
async function precreateOwnerOnlyFile(path: string): Promise<void> {
	const handle = await open(path, "wx", 0o600);
	try {
		await handle.chmod(0o600);
	} finally {
		await handle.close();
	}
}

function quote(path: string): string {
	const escaped = path.replaceAll("\\", DOUBLE_BACKSLASH).replaceAll('"', ESCAPED_QUOTE);

	return `"${escaped}"`;
}

interface BatchResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

interface BatchOptions {
	timeoutMs?: number | undefined;
}

async function runBatch(
	target: SftpBackupTarget,
	commands: readonly string[],
	signal: AbortSignal,
	options: BatchOptions = {},
): Promise<BatchResult> {
	const args = [
		"-b",
		"-",
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		`UserKnownHostsFile=${target.knownHostsPath}`,
		"-o",
		`ConnectTimeout=${SFTP_CONNECT_TIMEOUT_MS / 1000}`,
		"-o",
		`ServerAliveInterval=${SERVER_ALIVE_INTERVAL_SECONDS}`,
		"-o",
		`ServerAliveCountMax=${SERVER_ALIVE_COUNT_MAX}`,
		"-i",
		target.privateKeyPath,
		"-P",
		String(target.port),
		"--",
		`${target.username}@${target.host}`,
	];
	const child = spawn("sftp", args, {
		signal: timeoutSignal(options.timeoutMs ?? SFTP_BATCH_TIMEOUT_MS, signal),
		// sftp needs PATH, HOME and TMPDIR; the server's credentials stay in this process.
		env: withoutSecretEnv(),
	});
	let stdout = "";
	let stderr = "";
	let outputBytes = 0;
	let outputCapped = false;
	const appendChunk = (chunk: string, isStdout: boolean): void => {
		if (outputCapped) return;

		outputBytes += Buffer.byteLength(chunk);
		if (outputBytes > SFTP_OUTPUT_MAX_BYTES) {
			// Kill now and drop everything further: the batch fails below on the
			// killed exit code, and memory stays bounded by the cap plus one chunk.
			outputCapped = true;
			child.kill();

			return;
		}

		if (isStdout) stdout += chunk;
		else stderr += chunk;
	};
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => appendChunk(chunk, true));
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => appendChunk(chunk, false));
	const settled = new Promise<BatchResult>((resolve, reject) => {
		child.on("error", reject);
		// A client that exits before reading its batch (bad host, rejected key) closes the pipe; without this listener
		// Bun raises the resulting stdin EPIPE as an uncaught exception that can take the server down with it.
		child.stdin.on("error", (error: Error) => {
			child.kill();
			reject(error);
		});
		child.on("close", (code) => resolve({ code, stdout, stderr }));
		child.stdin.end(`${commands.join("\n")}\n`);
	});
	let result: BatchResult;
	try {
		result = await settled;
	} catch (error) {
		throw targetError("backup.target_unreachable", "SFTP batch failed", target.id, error);
	}
	if (result.code !== 0) {
		throw targetError("backup.target_unreachable", "SFTP batch failed", target.id, new Error(`exit ${String(result.code)}`));
	}

	return result;
}

export async function testSftp(target: SftpBackupTarget, signal: AbortSignal): Promise<void> {
	assertSftpSupported(target.id);
	await runBatch(target, [`cd ${quote(target.remoteDir)}`, "pwd"], signal);
}

export async function uploadSftp(target: SftpBackupTarget, replication: BackupReplication, signal: AbortSignal): Promise<void> {
	assertSftpSupported(target.id);
	const remote = joinRemoteDir(target.remoteDir, replication.fileName);
	const remoteManifest = joinRemoteDir(target.remoteDir, backupManifestName(replication.fileName));
	await withTempPath(join(serverConfig.paths.backups, `.rv-sftp-${replication.fileName}`), ".tmp", async (tempPath) => {
		// awaits: sequential — the owner-only target must exist before sftp writes into it
		await precreateOwnerOnlyFile(tempPath);
		// One batch puts both files before the verification get runs in the same session.
		await runBatch(
			target,
			[
				`put ${quote(replication.filePath)} ${quote(remote)}`,
				`put ${quote(backupManifestPath(replication.filePath))} ${quote(remoteManifest)}`,
				`get ${quote(remote)} ${quote(tempPath)}`,
			],
			signal,
			{ timeoutMs: transferTimeoutMs(replication.manifest.sizeBytes * 2) },
		);
		// The database payload hash is the manifest's sha256, already verified against these bytes before
		// replication: re-hashing the source here would only repeat that pass. A source changed since then
		// still fails the download-back comparison below.
		const { sha256 } = await hashBackupFile(tempPath);
		if (!constantTimeEquals(sha256, replication.manifest.sha256)) {
			throw targetError("backup.target_verification_failed", "SFTP copy does not match its manifest", target.id);
		}
	});
}

async function downloadRemoteManifest(
	target: SftpBackupTarget,
	name: string,
	signal: AbortSignal,
	instanceId: string,
): Promise<BackupManifest | null> {
	const remoteManifest = joinRemoteDir(target.remoteDir, backupManifestName(name));

	return await withTempPath(join(serverConfig.paths.backups, `.rv-sftp-${name}.manifest`), ".tmp", async (tempPath) => {
		await precreateOwnerOnlyFile(tempPath);
		try {
			await runBatch(target, [`get ${quote(remoteManifest)} ${quote(tempPath)}`], signal);
		} catch {
			return null;
		}
		const raw = await Bun.file(tempPath)
			.text()
			.catch(() => null);
		const manifest = safeParseJson(raw);
		if (!isBackupManifest(manifest) || manifest.instanceId !== instanceId) return null;

		return manifest;
	});
}

/** A remote copy counts as verified only when its downloaded bytes hash to the sha256 in its downloaded manifest. */
async function isVerifiedRemoteCopy(
	target: SftpBackupTarget,
	name: string,
	signal: AbortSignal,
	manifest: BackupManifest,
): Promise<boolean> {
	const remote = joinRemoteDir(target.remoteDir, name);

	return await withTempPath(join(serverConfig.paths.backups, `.rv-sftp-${name}`), ".tmp", async (tempPath) => {
		await precreateOwnerOnlyFile(tempPath);
		try {
			await runBatch(target, [`get ${quote(remote)} ${quote(tempPath)}`], signal, {
				timeoutMs: transferTimeoutMs(manifest.sizeBytes),
			});
		} catch {
			return false;
		}
		const { sha256, sizeBytes } = await hashBackupFile(tempPath);

		return sizeBytes === manifest.sizeBytes && constantTimeEquals(sha256, manifest.sha256);
	});
}

async function findNewestVerifiedRemote(
	target: SftpBackupTarget,
	owned: ReadonlyMap<string, BackupManifest>,
	names: readonly string[],
	signal: AbortSignal,
): Promise<string | null> {
	for (const name of names) {
		const manifest = owned.get(name);
		if (manifest && (await isVerifiedRemoteCopy(target, name, signal, manifest))) return name;
	}

	return null;
}

/**
 * Prunes old remote copies; the newest verified copy is always kept. `verifiedFileName` is the
 * copy the caller just uploaded and verified, so it is not downloaded and hashed again.
 */
export async function applySftpRetention(
	target: SftpBackupTarget,
	signal: AbortSignal,
	verifiedFileName: string | null = null,
): Promise<string[]> {
	assertSftpSupported(target.id);
	const listing = await runBatch(target, [`ls -1 ${quote(target.remoteDir)}`], signal);
	const entries = listing.stdout.split("\n").map((line) => line.trim().split(LIST_WHITESPACE_REGEX).at(-1) ?? "");
	const names = entries
		.filter((name) => BACKUP_FILE_PATTERN.test(name))
		.toSorted()
		.toReversed();
	// Only copies paired with a valid manifest written by this server's data directory are
	// managed by retention: manifestless, legacy and foreign copies are never counted or deleted,
	// and every deletion then has both files present.
	const instanceId = await backupInstanceId();
	const owned = new Map<string, BackupManifest>();
	for (const name of names) {
		if (!entries.includes(backupManifestName(name))) continue;
		const manifest = await downloadRemoteManifest(target, name, signal, instanceId);
		if (manifest) owned.set(name, manifest);
	}
	const ownedNames = [...owned.keys()];
	const hinted = newestVerifiedHint(ownedNames, verifiedFileName);
	const newestVerified = hinted ?? (await findNewestVerifiedRemote(target, owned, ownedNames, signal));
	const toDelete = selectBackupsToDelete(ownedNames, target.retentionCount, newestVerified);
	if (toDelete.length === 0) return toDelete;

	const commands: string[] = [];
	for (const name of toDelete) {
		commands.push(
			`rm ${quote(joinRemoteDir(target.remoteDir, name))}`,
			`rm ${quote(joinRemoteDir(target.remoteDir, backupManifestName(name)))}`,
		);
	}
	await runBatch(target, commands, signal, { timeoutMs: SFTP_BATCH_TIMEOUT_MS + commands.length * SFTP_DELETE_TIMEOUT_MS });

	return toDelete;
}
